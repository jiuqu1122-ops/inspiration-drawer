import { defaultLayout, defaultStyle, validOptions, type MarkStyle, type SheetLayout } from './cmfSheetOptions';
export type CmfMaterial = { id: string; name: string; color: string; hex?: string; material: string; finish: string };
export type CmfPart = { id: string; code: string; name: string; materialId: string | null; note?: string };
export type CmfPoint = { x: number; y: number };
export type CmfMark = { partId: string; point: CmfPoint; cardPosition?: CmfPoint; mask?: string; style?: Partial<MarkStyle> };
export type CmfView = { id: string; name: string; image: string; width: number; height: number; marks: CmfMark[]; idImage?: string; layout?: Partial<SheetLayout> };
export type CmfProject = { version: 1; cover?: boolean; summary?: boolean; layout?: Partial<SheetLayout>; style?: Partial<MarkStyle>; name: string; parts: CmfPart[]; materials: CmfMaterial[]; views: CmfView[] };
export type CmfBomField = 'code' | 'name' | 'color' | 'material' | 'finish';
export type CmfBomMapping = Record<CmfBomField, number>;
export const newCmfProject = (): CmfProject => ({ version: 1, name: '未命名 CMF', parts: [], materials: [], views: [] });
export const cmfColor = (value?: string) => /^#[\da-f]{6}$/i.test(value ?? '') ? value! : '#888e97';
export const cmfBomLabels: Record<CmfBomField, string> = { code: '部件编号', name: '部件名称', color: '颜色', material: '材质', finish: '工艺' };
const headerAliases = {
  code: /^(?:部件编号|零件编号|物料编码|料号|物料编号|编号|part(?:number|no|id)|sku|code)$/,
  name: /^(?:部件名称|零件名称|物料名称|名称|partname|name|description)$/,
  color: /^(?:颜色|色号|配色|color|colour)$/,
  material: /^(?:材质|材料|material)$/,
  finish: /^(?:工艺|表面处理|表面工艺|finish|surfacefinish)$/,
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
    const cell = (field: CmfBomField) => (row[mapping[field]] ?? '').trim().slice(0, 240);
    const code = cell('code'), name = cell('name');
    if (!code && !name) continue;
    if (!code || !name || codes.has(code)) throw new Error(`BOM 中有缺少编号、名称或重复编号的部件（${code || name}）。`);
    codes.add(code);
    const existing = parts.findIndex(part => part.code === code);
    const spec = { color: cell('color'), material: cell('material'), finish: cell('finish') };
    let materialId = existing < 0 ? null : parts[existing].materialId;
    if (Object.values(spec).some(Boolean)) {
      const match = materials.find(item => item.color === spec.color && item.material === spec.material && item.finish === spec.finish);
      const material = match ?? { id: crypto.randomUUID(), name: [spec.material, spec.color, spec.finish].filter(Boolean).join(' · '), ...spec };
      if (!match) materials.push(material);
      materialId = material.id;
    }
    const part = { ...parts[existing], id: parts[existing]?.id ?? crypto.randomUUID(), code, name, materialId };
    if (existing < 0) parts.push(part);
    else parts[existing] = part;
  }
  if (!codes.size) throw new Error('BOM 里没有可导入的部件。');
  if (parts.length > 1_000) throw new Error('每个 CMF 工程最多保存 1000 个部件。');
  return { ...project, parts, materials };
}

const imageSource = (value: unknown) => typeof value === 'string' && /^data:image\/(png|jpe?g|webp);base64,/i.test(value);
const string = (value: unknown) => typeof value === 'string';
const coordinate = (value: unknown) => typeof value === 'number' && value >= 0 && value <= 1;
export function readCmfProject(source: string): CmfProject {
  const project = JSON.parse(source) as CmfProject;
  if (!project || project.version !== 1 || !string(project.name)
    || [project.cover, project.summary].some(v => v !== undefined && typeof v !== 'boolean')
    || !validOptions(project.layout, defaultLayout) || !validOptions(project.style, defaultStyle)
    || !Array.isArray(project.parts) || !Array.isArray(project.materials) || !Array.isArray(project.views)
    || project.parts.length > 1_000 || project.views.length > 20
    || project.materials.some(m => !m || (m.hex !== undefined && (typeof m.hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(m.hex))) || ![m.id, m.name, m.color, m.material, m.finish].every(string))) throw new Error('无法读取此 CMF 工程。');
  const materials = new Set(project.materials.map(item => item.id));
  if (materials.size !== project.materials.length || project.parts.some(p => !p || (p.note !== undefined && !string(p.note)) || ![p.id,p.code,p.name].every(string)
    || (p.materialId !== null && !materials.has(p.materialId)))) throw new Error('CMF 部件或材质关联无效。');
  const parts = new Set(project.parts.map(item => item.id));
  if (parts.size !== project.parts.length || new Set(project.views.map(item => item?.id)).size !== project.views.length
    || project.views.some(v => !v || !validOptions(v.layout, defaultLayout) || !string(v.id) || !string(v.name) || !imageSource(v.image)
      || ![v.width, v.height].every(d => Number.isInteger(d) && d > 0) || v.width * v.height > 24_000_000
      || (v.idImage !== undefined && !imageSource(v.idImage))
      || !Array.isArray(v.marks) || v.marks.length > parts.size
      || v.marks.some(m => !m || !validOptions(m.style, defaultStyle) || !parts.has(m.partId) || !coordinate(m.point?.x) || !coordinate(m.point?.y)
        || (m.cardPosition !== undefined && ![m.cardPosition?.x, m.cardPosition?.y].every(coordinate))
        || (m.mask !== undefined && !imageSource(m.mask)))
      || new Set(v.marks.map(m => m.partId)).size !== v.marks.length)) throw new Error('CMF 工程中的视图或蒙版无效。');
  return project;
}
