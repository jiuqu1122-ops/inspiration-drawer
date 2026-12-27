import { defaultLayout, defaultStyle, validOptions, type MarkStyle, type SheetLayout } from './cmfSheetOptions';
import { maxCmfOverlays } from './cmfOverlays';
export type CmfPantoneMatch = {
  section: string; code: string; sourceHex: string; swatchHex: string; deltaE: number;
  version?: string; provenance?: string; alternative?: { code: string; deltaE: number };
};
export type CmfMaterial = {
  id: string; name: string; color: string; hex?: string; material: string; finish: string;
  pantone?: CmfPantoneMatch;
  reviewColor?: boolean;
};
export type CmfPart = { id: string; code: string; name: string; materialId: string | null; note?: string };
export type CmfPoint = { x: number; y: number };
export const dimensionUnits = ['mm', 'cm', 'm', 'in'] as const;
export type CmfDimension = {
  id: string;
  start: CmfPoint;
  end: CmfPoint;
  /** Signed perpendicular distance as a fraction of the longer side of the product image. */
  offset: number;
  /** Preserve significant trailing zeros supplied by the designer. */
  value: string;
  unit: typeof dimensionUnits[number];
};
export const validDimensionValue = (value: unknown) => typeof value === 'string' && value.length <= 16
  && /^(?:\d+|\d*\.\d+)$/.test(value) && Number(value) > 0;
export type CmfOverlay = {
  id: string; name: string; image: string; width: number; height: number;
  /** Center in normalized sheet coordinates. */
  x: number; y: number;
  percent: number; opacity: number; hidden: boolean;
};
export type CmfMark = {
  partId: string;
  /** The point is relative to the named overlay, or to the base photo when omitted. */
  overlayId?: string; point: CmfPoint;
  cardPosition?: CmfPoint; mask?: string; style?: Partial<MarkStyle>;
};
export type CmfView = {
  id: string; name: string; image: string; width: number; height: number;
  /** Percent of the fitted image on this sheet. Source pixels and annotation coordinates stay unchanged. */
  imagePercent?: number;
  /** Paint order, bottom to top. */
  overlays?: CmfOverlay[];
  marks: CmfMark[]; dimensions?: CmfDimension[]; idImage?: string; layout?: Partial<SheetLayout>;
};
export function clampCmfImagePercent(n: number) {
  return Number.isFinite(n) ? Math.min(200, Math.max(10, Math.round(n))) : 100;
}
export const cmfDocumentFields = { revision: '图纸版本', designer: '设计师', reviewer: '审核人', date: '出图日期' };
export type CmfProject = {
  version: 1; cover?: boolean; summary?: boolean; layout?: Partial<SheetLayout>; style?: Partial<MarkStyle>;
  documentInfo?: Partial<Record<keyof typeof cmfDocumentFields, string>>;
  name: string; parts: CmfPart[]; materials: CmfMaterial[]; views: CmfView[];
};
export type CmfBomField = 'code' | 'name' | 'color' | 'material' | 'finish' | 'hex' | 'note';
export type CmfBomMapping = Record<CmfBomField, number>;
export const newCmfProject = (): CmfProject => ({ version: 1, name: '未命名 CMF', parts: [], materials: [], views: [] });
export const cmfColor = (value?: string) => /^#[\da-f]{6}$/i.test(value ?? '') ? value! : '#888e97';
export const cmfBomLabels: Record<CmfBomField, string> = { code: '部件编号', name: '部件名称', color: '颜色', material: '材质', finish: '工艺', hex: 'HEX', note: '备注' };
const headerAliases = {
  code: /^(?:部件编号|零件编号|物料编码|料号|物料编号|编号|part(?:number|no|id)|sku|code)$/,
  name: /^(?:部件名称|零件名称|物料名称|名称|partname|name|description)$/,
  color: /^(?:颜色|色号|配色|color|colour)$/,
  material: /^(?:材质|材料|基材|material)$/,
  finish: /^(?:工艺|表面处理|表面工艺|finish|surfacefinish)$/,
  hex: /^(?:hex|色值|十六进制色值|hexcolor)$/,
  note: /^(?:备注|说明|工艺备注|notes?|remarks?)$/,
};

export function inferCmfBomMapping(headers: string[]): CmfBomMapping {
  const keys = headers.map(header => header.normalize('NFKC').toLowerCase().replace(/[\s_.-]+/g, ''));
  return Object.fromEntries(Object.entries(headerAliases).map(([field, pattern]) => [
    field, keys.findIndex(label => pattern.test(label)),
  ])) as CmfBomMapping;
}

export function parseCmfCsv(input: string): string[][] {
  const source = input.replace(/^\uFEFF/, '');
  const delimiter = source.split(/\r?\n/, 1)[0].includes('\t') ? '\t' : ',';
  const result: string[][] = [];
  let row: string[] = [], value = '', quoted = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === '"' && (quoted || !value)) {
      if (quoted && source[i + 1] === '"') { value += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && char === delimiter) {
      row.push(value); value = '';
    } else if (!quoted && (char === '\n' || char === '\r')) {
      row.push(value); result.push(row); value = ''; row = [];
      if (char === '\r' && source[i + 1] === '\n') i++;
    } else value += char;
  }
  if (quoted) throw new Error('BOM 的引用字段未闭合。');
  if (row.length || value) result.push([...row, value]);
  return result.filter(cells => cells.some(cell => cell.trim()));
}

export function applyCmfBom(project: CmfProject, rows: string[][], mapping: CmfBomMapping) {
  if (mapping.name < 0 || mapping.code < 0 || mapping.name === mapping.code) throw new Error('请选择不同的部件编号列和名称列。');
  const codes = new Set<string>();
  const parts = [...project.parts];
  const materials = [...project.materials];
  for (const row of rows) {
    const cell = (field: CmfBomField) => (row[mapping[field]] ?? '').trim().slice(0, field === 'note' ? 2000 : 240);
    const code = cell('code'), name = cell('name');
    if (!code && !name) continue;
    if (!code || !name || codes.has(code)) throw new Error(`BOM 中有缺少编号、名称或重复编号的部件（${code || name}）。`);
    codes.add(code);
    const existing = parts.findIndex(part => part.code === code);
    let materialId = existing < 0 ? null : parts[existing].materialId;
    const suppliedHex = cell('hex');
    if (suppliedHex && !/^#?[\da-f]{6}$/i.test(suppliedHex)) throw new Error(`部件 ${code} 的 HEX 色值无效。`);
    if (suppliedHex || cell('color') || cell('material') || cell('finish')) {
      const previous = materials.find(item => item.id === materialId);
      const color = cell('color') || previous?.color || '';
      const hex = suppliedHex ? '#' + suppliedHex.replace(/^#/, '') : color === previous?.color ? previous.hex : undefined;
      const spec = updateCmfMaterial(previous ?? { id: '', name: '', color: '', material: '', finish: '' }, {
        color, hex, material: cell('material') || previous?.material || '', finish: cell('finish') || previous?.finish || '',
      }, name);
      const match = materials.find(item => item.color === spec.color && item.hex === spec.hex && item.material === spec.material
        && item.finish === spec.finish && item.name === spec.name && item.pantone === spec.pantone && item.reviewColor === spec.reviewColor);
      const material = match ?? { ...spec, id: crypto.randomUUID() };
      if (!match) materials.push(material);
      materialId = material.id;
    }
    const part = { ...parts[existing], id: parts[existing]?.id ?? crypto.randomUUID(), code, name, materialId,
      ...(cell('note') && { note: cell('note') }) };
    if (existing < 0) parts.push(part);
    else parts[existing] = part;
  }
  if (!codes.size) throw new Error('BOM 里没有可导入的部件。');
  if (parts.length > 1_000) throw new Error('每个 CMF 工程最多保存 1000 个部件。');
  return { ...project, parts, materials };
}

export function cmfMaterialName(spec: Omit<CmfMaterial, 'name' | 'id'>) {
  return [spec.material, spec.color || spec.hex, spec.finish].filter(Boolean).join(' · ').slice(0, 240);
}

export const hasCmfColorCode = (color: string) => /\d|pantone|潘通/i.test(color);

// Only the saved match proves that the displayed code was generated automatically.
export function updateCmfMaterial(previous: CmfMaterial,
  changes: Partial<Pick<CmfMaterial, 'name' | 'color' | 'hex' | 'material' | 'finish'>>, fallbackName: string) {
  const next = { ...previous, ...changes };
  if (next.hex?.toUpperCase() === previous.hex?.toUpperCase()) next.hex = previous.hex;
  if (next.color !== previous.color) {
    delete next.pantone;
    delete next.reviewColor;
  } else if (next.hex !== previous.hex) {
    if (previous.pantone?.code === previous.color) {
      next.color = '';
    } else if (/^#[\da-f]{6}$/i.test(previous.color)) {
      if (next.hex && next.hex.toUpperCase() !== previous.color.toUpperCase()) next.color = '';
    } else if (hasCmfColorCode(previous.color)) {
      next.reviewColor = true;
    }
    delete next.pantone;
  }
  if (changes.name === undefined && previous.name === cmfMaterialName(previous)) {
    next.name = cmfMaterialName(next) || fallbackName;
  }
  return next;
}

const imageSource = (value: unknown) => typeof value === 'string' && /^data:image\/(png|jpe?g|webp);base64,/i.test(value);
const string = (value: unknown) => typeof value === 'string';
const coordinate = (value: unknown) => typeof value === 'number' && value >= 0 && value <= 1;
const validImageSize = ({ width, height }: { width: number; height: number }) =>
  Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0 && width * height <= 24_000_000;
function validOverlays(items: CmfOverlay[] | undefined) {
  return items === undefined || (Array.isArray(items) && items.length <= maxCmfOverlays
    && items.every(layer => layer && string(layer.id) && layer.id.trim() && string(layer.name)
      && typeof layer.image === 'string' && /^data:image\/(png|jpe?g|webp);base64,[a-z0-9+/]+={0,2}$/i.test(layer.image)
      && validImageSize(layer) && coordinate(layer.x) && coordinate(layer.y)
      && layer.percent === clampCmfImagePercent(layer.percent)
      && Number.isInteger(layer.opacity) && layer.opacity >= 0 && layer.opacity <= 100 && typeof layer.hidden === 'boolean')
    && new Set(items.map(layer => layer.id)).size === items.length);
}
function validDimensions(items: CmfDimension[] | undefined) {
  return items === undefined || (Array.isArray(items) && items.every(d => d && string(d.id) && d.id.trim()
    && [d.start?.x, d.start?.y, d.end?.x, d.end?.y].every(coordinate)
    && (d.start.x !== d.end.x || d.start.y !== d.end.y)
    && Number.isFinite(d.offset) && Math.abs(d.offset) <= 1
    && validDimensionValue(d.value) && dimensionUnits.includes(d.unit))
    && new Set(items.map(d => d.id)).size === items.length);
}
export function readCmfProject(source: string): CmfProject {
  const project = JSON.parse(source) as CmfProject;
  const info = project?.documentInfo;
  if (info !== undefined && (!info || typeof info !== 'object' || Array.isArray(info)
    || Object.values(info).some(v => typeof v !== 'string' || v.length > 80))) throw new Error('CMF 图纸信息无效。');
  if (!project || project.version !== 1 || !string(project.name)
    || [project.cover, project.summary].some(v => v !== undefined && typeof v !== 'boolean')
    || !validOptions(project.layout, defaultLayout) || !validOptions(project.style, defaultStyle)
    || !Array.isArray(project.parts) || !Array.isArray(project.materials) || !Array.isArray(project.views)
    || project.parts.length > 1_000 || project.views.length > 20
    || project.materials.some(m => !m || (m.reviewColor !== undefined && typeof m.reviewColor !== 'boolean')
      || (m.hex !== undefined && (typeof m.hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(m.hex))) || ![m.id, m.name, m.color, m.material, m.finish].every(string))) throw new Error('无法读取此 CMF 工程。');
  const materials = new Set(project.materials.map(item => item.id));
  if (materials.size !== project.materials.length || project.parts.some(p => !p || (p.note !== undefined && !string(p.note)) || ![p.id,p.code,p.name].every(string)
    || (p.materialId !== null && !materials.has(p.materialId)))) throw new Error('CMF 部件或材质关联无效。');
  const parts = new Set(project.parts.map(item => item.id));
  if (parts.size !== project.parts.length || new Set(project.views.map(item => item?.id)).size !== project.views.length
    || project.views.some(v => !v || !validOptions(v.layout, defaultLayout) || !string(v.id) || !string(v.name) || !imageSource(v.image)
      || !validImageSize(v) || !validOverlays(v.overlays)
      || (v.imagePercent !== undefined && v.imagePercent !== clampCmfImagePercent(v.imagePercent))
      || (v.idImage !== undefined && !imageSource(v.idImage))
      || !validDimensions(v.dimensions) || !Array.isArray(v.marks) || v.marks.length > parts.size
      || v.marks.some(m => !m || !validOptions(m.style, defaultStyle) || !parts.has(m.partId) || !coordinate(m.point?.x) || !coordinate(m.point?.y)
        || (m.overlayId !== undefined && (m.mask !== undefined || !v.overlays?.some(layer => layer.id === m.overlayId)))
        || (m.cardPosition !== undefined && ![m.cardPosition?.x, m.cardPosition?.y].every(coordinate))
        || (m.mask !== undefined && !imageSource(m.mask)))
      || new Set(v.marks.map(m => m.partId)).size !== v.marks.length)) throw new Error('CMF 工程中的视图或蒙版无效。');
  return project;
}
