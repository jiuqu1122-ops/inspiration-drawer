import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { cmfRows } from './cmfData';
import { CmfPartList, filterParts } from './CmfPartList';
import { newCmfProject, type CmfView } from './cmfProject';

const part = { id: 'a', code: 'P-1', name: '上盖', materialId: 'shell' };
const other = { id: 'b', code: 'P-2', name: '底座', materialId: null };
const front: CmfView = { id: 'front', name: '正面', image: '', width: 200, height: 200,
  marks: [{ partId: 'a', point: { x: .6, y: .5 } }] };
const back: CmfView = { ...front, id: 'back', name: '背面', marks: [{ partId: 'b', point: { x: .3, y: .2 } }] };
const rows = cmfRows({ ...newCmfProject(), parts: [part, other], views: [front, back],
  materials: [{ id: 'shell', name: '外壳', material: 'ABS', finish: '蚀纹', color: '灰白 25A', hex: '#eae5de' }] });
const props = { rows, view: front, selectedId: 'a', disabled: false, renaming: '', setRenaming: vi.fn(),
  onSelect: vi.fn(), onRename: vi.fn(), onAdd: vi.fn() };

describe('CMF parts pane', () => {
  it('matches part names, codes, materials, finishes and color references together', () => {
    const result = filterParts(props, '上盖 p-1 abs 蚀纹 25a #EAE5DE', false);
    expect(result.total).toBe(1);
    expect(result.visible[0].part).toBe(part);
    expect(result.pending).toBe(0);
    expect(filterParts(props, '上盖 底座', false).visible).toEqual([]);
  });

  it('filters by the current view only, including a pending segmentation draft', () => {
    expect(filterParts(props, '', true).visible[0].part).toBe(other);
    expect(filterParts({ rows, view: back }, '', true).visible[0].part).toBe(part);
    expect(filterParts({ rows }, '', true).pending).toBe(2);
    const draft = { ...other, id: 'draft', code: 'P-3' };
    const view = { ...front, marks: [...front.marks, { partId: 'draft', point: { x: .1, y: .1 } }] };
    expect(filterParts({ rows, draft, view }, 'p-3', false).visible[0].part).toBe(draft);
    expect(filterParts({ rows, draft, view }, '', true).pending).toBe(1);
    expect(rows).toHaveLength(2);
  });

  it('renders swatches, selection, mark status, drag handles, rename input and empty guidance', () => {
    const html = renderToStaticMarkup(<CmfPartList {...props} onPartDrag={vi.fn()}/>);
    expect(html).toContain('background-color:#eae5de');
    expect(html).toContain('ABS · 灰白 25A · 蚀纹');
    expect(html).toContain('未指定材质');
    expect(html).toContain('aria-label="已标注"');
    expect(html).toContain('aria-label="未标注"');
    expect(html).toContain('aria-pressed="true" draggable="true"');
    expect(renderToStaticMarkup(<CmfPartList {...props} renaming="a"/>)).toContain('aria-label="重命名部件"');
    expect(renderToStaticMarkup(<CmfPartList {...props} rows={[]}/>)).toContain('导入 BOM');
  });
});
