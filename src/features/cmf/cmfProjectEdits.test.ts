import { describe, expect, it } from 'vitest';
import { applyAiColors, applyCmfAnnotations, pendingAiColors } from './cmfAiAnnotations';
import { cmfRows, editCmfRow } from './cmfData';
import { buildCmfCsv } from './cmfExport';
import { beginHistory, markHistorySaved, recordProject, stepHistory } from './cmfHistory';
import { applyCmfBom, cmfMaterialName, inferCmfBomMapping, newCmfProject, parseCmfCsv, readCmfProject, updateCmfMaterial } from './cmfProject';
import { buildCmfSvg } from './cmfSvg';

const match = { section: 'C', code: 'PANTONE 186 C', sourceHex: '#C8102E', swatchHex: '#C8102E', deltaE: 0 };
const green = '#00FF00';
const bom = inferCmfBomMapping(['编号', '名称', 'HEX', '色号', '材质']);

function fixture(shared = false) {
  const initial = newCmfProject();
  initial.views.push({ id: 'front', name: '正视', width: 800, height: 600, image: 'data:image/png;base64,AA==', marks: [] });
  const project = applyCmfAnnotations(initial, 'front', [
    { x: .2, y: .3, name: '面板', material: 'ABS', finish: '磨砂' },
  ], undefined, new Map([['面板', match]])).project;
  if (shared) project.parts.push({ ...project.parts[0], id: 'other', code: 'P-2', name: '底板' });
  return project;
}

describe('CMF color edits', () => {
  it.each(['row', 'bom'] as const)('drops stale automatic codes after a %s edit without changing other users of the material', entry => {
    const project = fixture(true);
    const edited = entry === 'row'
      ? editCmfRow(project, project.parts[0].id, 'hex', green, 'changed')
      : applyCmfBom(project, [['P-1', '面板', green.slice(1)]], bom);
    const saved = readCmfProject(JSON.stringify(edited));
    const [changed, other] = cmfRows(saved);
    expect(changed.material).toMatchObject({ color: '', hex: green, name: 'ABS · #00FF00 · 磨砂' });
    expect(changed.material?.pantone).toBeUndefined();
    expect(other.material).toEqual(project.materials[0]);
    expect(other.material?.pantone).toEqual(match);
    const [, first, second] = parseCmfCsv(new TextDecoder().decode(buildCmfCsv(saved)));
    expect([first[2], first[6], second[2], second[6]]).toEqual(['', green, match.code, match.sourceHex]);
    const svg = new TextDecoder().decode(buildCmfSvg(saved, saved.views[0]));
    expect(svg).toContain(green);
    expect(svg).not.toContain('186 C');
    const pending = pendingAiColors(saved, 'front');
    expect(pending.map(part => part.spec?.hex)).toEqual([green]);
    const matched = applyAiColors(saved, pending, new Map([['p0', { ...match, code: 'PANTONE 123 C', sourceHex: green }]]));
    expect(pendingAiColors(matched, 'front')).toHaveLength(0);
    expect(cmfRows(matched)[0].material?.color).toBe('PANTONE 123 C');
  });

  it('keeps automatic matches for case-only edits and non-color BOM updates', () => {
    const project = fixture(true);
    const lower = match.sourceHex.toLowerCase();
    expect(editCmfRow(project, project.parts[0].id, 'hex', lower, 'changed')).toBe(project);
    expect(updateCmfMaterial(project.materials[0], { hex: lower }, '面板')).toEqual(project.materials[0]);
    const same = applyCmfBom(project, [['P-1', '面板', lower]], bom);
    expect(same.materials).toHaveLength(1);
    expect(same.parts[0].materialId).toBe(same.parts[1].materialId);
    const updated = applyCmfBom(same, [['P-1', '面板', '', '', 'PC']], bom);
    expect(cmfRows(updated)[0].material).toMatchObject({ material: 'PC', pantone: match });
    expect(pendingAiColors(updated, 'front')).toHaveLength(0);
  });

  it('preserves explicit new BOM codes and asks for review of retained manual codes', () => {
    const auto = fixture();
    const manual = applyCmfBom(auto, [['P-1', '面板', green, 'PANTONE 456 U']], bom);
    const assigned = cmfRows(manual)[0].material!;
    expect(assigned.color).toBe('PANTONE 456 U');
    expect(assigned.pantone).toBeUndefined();
    expect(assigned.reviewColor).toBeUndefined();
    for (const edited of [
      applyCmfBom(manual, [['P-1', '面板', '#ABABAB']], bom),
      editCmfRow(manual, manual.parts[0].id, 'hex', '#ABABAB', 'changed'),
    ]) {
      const saved = readCmfProject(JSON.stringify(edited));
      const [row] = cmfRows(saved);
      expect(row.material).toMatchObject({ color: assigned.color, reviewColor: true });
      expect(row.missing).toContain('色号待复核');
      expect(pendingAiColors(saved, 'front')).toHaveLength(0);
      expect(updateCmfMaterial(row.material!, { color: '新色号' }, '面板').reviewColor).toBeUndefined();
    }
  });

  it('keeps a user-defined name and clears an obsolete HEX label when replacing the swatch', () => {
    const original = fixture().materials[0];
    expect(cmfMaterialName(original)).toContain(match.code);
    const custom = updateCmfMaterial({ ...original, name: '自定义' }, { hex: green }, '面板');
    expect(custom).toMatchObject({ name: '自定义', color: '', hex: green });
    const raw = { ...custom, color: green };
    expect(updateCmfMaterial(raw, { hex: '#010203' }, '面板').color).toBe('');
    const colorOnly = { ...raw, hex: undefined };
    expect(updateCmfMaterial(colorOnly, { hex: green.toLowerCase() }, '面板').color).toBe(green);
  });
});

describe('CMF saved snapshots', () => {
  it('keeps undo boundaries across rapid typing and tracks the exact saved revision through redo', () => {
    const a = fixture();
    const first = recordProject(beginHistory(a), { ...a, name: 'A' }, 'name', 10);
    const saved = markHistorySaved(first, first.project);
    const later = recordProject(saved, { ...a, name: 'AB' }, 'name', 20);
    expect(later.saved.has(later.project)).toBe(false);
    const undo = stepHistory(later, 'undo');
    expect(undo.saved.has(undo.project)).toBe(true);
    const before = stepHistory(undo, 'undo');
    expect(before.saved.has(before.project)).toBe(false);
    const redo = stepHistory(before, 'redo');
    expect(redo.saved.has(redo.project)).toBe(true);
    expect(markHistorySaved(later, first.project).saved.has(later.project)).toBe(false);
  });
});
