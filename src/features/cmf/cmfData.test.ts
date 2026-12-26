import { describe, expect, it } from 'vitest';
import { beginHistory, recordProject, stepHistory } from './cmfHistory';
import { assignSample, cmfRows, editCmfRow, removeCmfParts } from './cmfData';
import { buildCmfCsv } from './cmfExport';
import { applyCmfBom, inferCmfBomMapping, newCmfProject, parseCmfCsv, readCmfProject } from './cmfProject';

function fixture() {
  const p = applyCmfBom(newCmfProject(), [['01', '前壳'], ['02', '后壳']], inferCmfBomMapping(['编号', '名称']));
  p.views.push({ id: 'v', name: '主视图', image: 'data:image/png;base64,AA==', width: 10, height: 10,
    marks: [{ partId: p.parts[0].id, point: { x: .2, y: .7 } }] });
  return p;
}

const sample = { id: 'preset', name: '细纹', material: 'ABS', color: 'PANTONE 186 C', hex: '#C8102E', finish: '磨砂' };

describe('CMF parts and history', () => {
  it('reviews missing attributes and preserves unselected parts during edits and removal', () => {
    const p = fixture();
    const [first, second] = p.parts;
    const applied = assignSample(p, new Set([first.id, second.id]), sample, '1');
    expect(cmfRows(applied).map(row => row.missing)).toEqual([[], ['标注']]);
    expect(applied.materials).toHaveLength(1);
    const next = editCmfRow(applied, first.id, 'finish', '抛光', '2');
    expect(cmfRows(next).map(row => row.material?.finish)).toEqual(['抛光', '磨砂']);
    expect(editCmfRow(next, first.id, 'code', '02', '3')).toBe(next);
    expect(editCmfRow(next, first.id, 'hex', 'invalid', '3')).toBe(next);
    const clean = removeCmfParts(next, new Set([first.id]));
    expect(clean.views[0].marks).toHaveLength(0);
    expect(next.views[0].marks).toHaveLength(1);
    expect(readCmfProject(JSON.stringify(clean)).parts[0].id).toBe(second.id);
  });

  it('round trips color code, hexadecimal value and multiline notes via BOM', () => {
    const p = fixture();
    p.parts[0].note = '前盖,配件\n复核';
    const applied = assignSample(p, new Set([p.parts[0].id]), sample, '1');
    const [headers, ...rows] = parseCmfCsv(new TextDecoder().decode(buildCmfCsv(applied)));
    const restored = applyCmfBom(newCmfProject(), rows, inferCmfBomMapping(headers));
    expect(restored.parts[0].note).toBe(p.parts[0].note);
    expect(restored.materials[0]).toMatchObject({ color: sample.color, hex: sample.hex });
    const changed = applyCmfBom(restored, [['01', '前壳', 'PC']], inferCmfBomMapping(['编号', '名称', '材质']));
    expect(cmfRows(changed)[0].material).toMatchObject({ material: 'PC', color: sample.color, hex: sample.hex, finish: sample.finish });
  });

  it('coalesces typing, reuses image references and clears future on a new edit', () => {
    const p = fixture();
    const typed = recordProject(recordProject(beginHistory(p), { ...p, name: '壳' }, 'name', 10), { ...p, name: '壳体' }, 'name', 120);
    expect(typed.past).toHaveLength(1);
    expect(typed.past[0].imageBytes).toBe(0);
    const removed = recordProject(typed, current => ({ ...current, views: [] }));
    expect(removed.past[1].imageBytes).toBe(p.views[0].image.length);
    const undo = stepHistory(removed, 'undo');
    expect(undo.project.views).toBe(p.views);
    expect(stepHistory(undo, 'redo').project.views).toEqual([]);
    expect(stepHistory(undo, 'undo').project).toBe(p);
    expect(recordProject(undo, p).future).toEqual([]);
    expect(beginHistory(p).past).toEqual([]);
  });
});
