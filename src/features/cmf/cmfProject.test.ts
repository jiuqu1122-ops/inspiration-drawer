import { describe, expect, it } from 'vitest';
import { applyCmfBom, inferCmfBomMapping, newCmfProject, parseCmfCsv, readCmfProject } from './cmfProject';
import { buildCmfCsv } from './cmfExport';
import { cmfCalloutLayout, cmfCalloutStyle } from './cmfCalloutLayout';

describe('CMF projects', () => {
  it('round trips optional cover information without requiring it on old projects', () => {
    const project = { ...newCmfProject(), documentInfo: { revision: 'B2', designer: '李', reviewer: '陈', date: '2026-12-25' } };
    expect(readCmfProject(JSON.stringify(project))).toEqual(project);
    expect(() => readCmfProject(JSON.stringify({ ...project, documentInfo: { designer: {} } }))).toThrow('图纸信息无效');
  });

  it('preserves quoted BOM fields and reuses matching materials across parts', () => {
    const [header, ...rows] = parseCmfCsv('\uFEFFPart No,Part Name,Color,Material,Finish\r\n001,"前盖, 上",#e6e6e6,ABS,磨砂\r\n002,后盖,#e6e6e6,ABS,磨砂');
    const mapping = inferCmfBomMapping(header);
    const imported = applyCmfBom(newCmfProject(), rows, mapping);
    const updated = applyCmfBom(imported, [['001', '面板']], mapping);

    expect(imported.parts[0]).toMatchObject({ code: '001', name: '前盖, 上' });
    expect(imported.materials).toHaveLength(1);
    expect(updated.parts[0]).toMatchObject({ id: imported.parts[0].id, name: '面板' });
    expect(updated.parts.map(part => part.materialId)).toEqual([imported.materials[0].id, imported.materials[0].id]);
    expect(parseCmfCsv(new TextDecoder().decode(buildCmfCsv(updated)))[1]).toEqual(['001', '面板', '#e6e6e6', 'ABS', '磨砂', '', '', '']);
    expect(readCmfProject(JSON.stringify(updated))).toEqual(updated);
  });

  it('rejects duplicate BOM codes and dangling material references', () => {
    const project = newCmfProject();
    const mapping = inferCmfBomMapping(['编号', '名称']);
    expect(() => applyCmfBom(project, [['A', '上盖'], ['A', '下盖']], mapping)).toThrow('重复编号');
    const broken = { ...project, parts: [{ id: 'part', code: 'A', name: '上盖', materialId: 'missing' }] };
    expect(() => readCmfProject(JSON.stringify(broken))).toThrow('材质关联无效');
  });

  it('keeps a manually positioned card on its page and connects to the facing edge', () => {
    const project = applyCmfBom(newCmfProject(), [['A', '上盖']], inferCmfBomMapping(['编号', '名称']));
    const mark = { partId: project.parts[0].id, point: { x: .8, y: .4 }, cardPosition: { x: 0, y: 1 } };
    const view = { id: 'front', name: '正视', image: 'data:image/png;base64,AA==', width: 900, height: 600, marks: [mark] };
    const source = { ...project, views: [view] };
    const saved = readCmfProject(JSON.stringify(source));
    const sheet = cmfCalloutLayout(saved, saved.views[0]);
    expect(sheet.cards[0].card).toEqual({ x: 0, y: sheet.height - cmfCalloutStyle.height });
    expect(sheet.cards[0].end.x).toBe(sheet.cards[0].w);
    const draft = cmfCalloutLayout(source, view, { partId: mark.partId, cardPosition: { x: 1, y: 0 } });
    expect(draft.cards[0].anchor).toEqual(sheet.cards[0].anchor);
    expect(draft.cards[0].end.x).toBe(draft.width - draft.cards[0].w);
    expect(view.marks[0].cardPosition).toEqual({ x: 0, y: 1 });
    mark.cardPosition.x = 1.1;
    expect(() => readCmfProject(JSON.stringify(source))).toThrow();
  });

  it('stacks nearby cards without overlapping and keeps leaders connected while dragging', () => {
    const project = applyCmfBom(newCmfProject(), [['A', '上盖'], ['B', '下盖'], ['C', '底座']], inferCmfBomMapping(['编号', '名称']));
    const view = { id: 'view', name: '正视', image: '', width: 1800, height: 400,
      marks: project.parts.map((part, index) => ({ partId: part.id, point: { x: .6, y: .91 + index * .01 } })),
    };
    const before = cmfCalloutLayout(project, view);
    const during = cmfCalloutLayout(project, view, { partId: project.parts[2].id, point: { x: .2, y: .15 } });
    expect(before.cards[1].card.y - before.cards[0].card.y).toBeGreaterThan(cmfCalloutStyle.height);
    expect(before.cards[2].card.y + cmfCalloutStyle.height).toBeLessThan(before.height);
    expect(during.cards[2].card).toEqual(before.cards[2].card);
    expect(during.cards[2].anchor).not.toEqual(before.cards[2].anchor);
    expect(during.cards[2].end).toEqual(before.cards[2].end);
  });
});
