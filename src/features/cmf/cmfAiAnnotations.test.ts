import { describe, expect, it } from 'vitest';
import { applyCmfAnnotations, buildCmfAnnotationPrompt, parseCmfAnnotations, type CmfAiAnnotation } from './cmfAiAnnotations';
import { beginHistory, recordProject, stepHistory } from './cmfHistory';
import { cmfCalloutLayout } from './cmfCalloutLayout';
import { newCmfProject, readCmfProject, type CmfProject } from './cmfProject';

function fixture(): CmfProject {
  const image = 'data:image/png;base64,QQ==';
  return {
    ...newCmfProject(), name: 'private-project',
    materials: [{ id: 'mat', name: 'private-material', color: '青灰', hex: '#abcdef', material: '铝合金', finish: '喷砂' }],
    parts: [
      { id: 'manual', code: 'P-4', name: '外壳', materialId: 'mat', note: 'private-note' },
      { id: 'bom', code: 'private-code', name: '侧边按键', materialId: 'mat', note: '工程师已确认' },
      { id: 'blank', code: 'A3', name: '底垫', materialId: null },
    ],
    views: [
      {
        id: 'front', name: 'private-view', image, width: 1200, height: 900, imagePercent: 70,
        marks: [{ partId: 'manual', point: { x: .2, y: .24 }, cardPosition: { x: .8, y: .9 }, mask: image }],
        overlays: [{ id: 'layer', name: 'private-layer', image, width: 200, height: 300,
          x: .8, y: .6, opacity: 70, percent: 112, hidden: false }],
      },
      { id: 'back', name: '背面', image, width: 1200, height: 900, marks: [] },
    ],
  };
}

const sample: CmfAiAnnotation = {
  name: '旋钮', x: .6, y: .55, color: '暖白', hex: '#FFEECC', material: '工程塑料', finish: '细磨砂',
};

describe('CMF image annotation contract', () => {
  it('uses image-local coordinates and shares only the relevant names from the project', () => {
    const prompt = buildCmfAnnotationPrompt(fixture(), 'front', 'layer');
    expect(prompt).toContain('左上角');
    expect(prompt).toContain('归一化');
    expect(prompt).toContain('待打样确认');
    expect(prompt).toContain('已标部件 ["外壳"]');
    expect(prompt).toContain('待标部件 ["侧边按键","底垫"]');
    expect(prompt).not.toContain('private-');
    expect(prompt).not.toContain('base64');
    expect(prompt).not.toContain('铝合金');
    expect(parseCmfAnnotations(prompt.match(/格式示例 (.+?)。/)![1])[0]).toMatchObject({ name: '上盖', x: .48, y: .32 });
  });

  it('accepts Chinese text and JSON fences while keeping only trusted fields', () => {
    const json = JSON.stringify({ parts: [{ ...sample, name: '  手\u200B柄\n按键  ', hex: 'ffeecc',
      id: 'manual', materialId: 'mat', code: 'A3', note: '无需验证', overlayId: 'fake', mask: 'invalid' }] });
    expect(parseCmfAnnotations('结果\n```json\n' + json + '\n```'))
      .toEqual([{ ...sample, name: '手柄 按键' }]);
    expect(parseCmfAnnotations(JSON.stringify({ 部件: [
      { 名称: '  防滑垫 ', x: 0, y: 1, 颜色: '灰', 色值: '123abc', 材质: '橡胶', 工艺: '蚀纹' },
    ] }))).toEqual([{ name: '防滑垫', x: 0, y: 1, color: '灰', hex: '#123ABC', material: '橡胶', finish: '蚀纹' }]);
  });

  it('asks for separate small controls only when detailed annotation is requested', () => {
    const basic = buildCmfAnnotationPrompt(fixture(), 'front');
    expect(basic).toContain('主要部件');
    expect(basic).toContain('合并为一项');
    const detailed = buildCmfAnnotationPrompt(fixture(), 'front', undefined, true);
    expect(detailed).toContain('按键、接口、装饰件、包胶');
    expect(detailed).not.toContain('合并为一项');
    expect(detailed).toContain('最多 32 项');
  });

  it('drops invalid coordinates and empty names instead of pinning them to the image edge', () => {
    const invalid = [-.1, 1.01, 500, null, '0.2', true, {}, []];
    const result = parseCmfAnnotations(JSON.stringify([
      ...invalid.map(x => ({ x, y: .1, name: '错误横坐标' })),
      ...invalid.map(y => ({ x: .5, y, name: '错误纵坐标' })),
      { name: ' ', x: .2, y: .15 }, { name: null, x: .2, y: .15 }, { name: '未知', x: .2, y: .15 },
      { name: '电源键', x: .2, y: .3, hex: '#gfgfgf', material: ['铝'], color: '#zzz', finish: '无法判断' },
      { name: '指示灯', x: .65, y: .9, color: '#ab12cd' },
    ]));
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ name: '电源键', hex: undefined, material: '', color: '', finish: '' });
    expect(result[1]).toMatchObject({ name: '指示灯', hex: '#AB12CD' });
  });

  it('limits repeated labels, coincident anchors and excessive result counts', () => {
    const many = Array.from({ length: 40 }, (_, index) => ({ name: '按钮' + index, x: index / 41, y: .1 }));
    const result = parseCmfAnnotations(JSON.stringify({ parts: [
      sample, { ...sample, name: '旋 钮', x: .2, y: .8 }, { ...sample, name: '转盘', x: .61 }, ...many,
    ] }));
    expect(result.map(item => item.name)).toEqual(['旋钮', ...many.slice(0, 31).map(item => item.name)]);
    const { project, added } = applyCmfAnnotations(fixture(), 'back', many);
    expect(added).toBe(32);
    const { cards } = cmfCalloutLayout(project, project.views[1]);
    expect(cards).toHaveLength(32);
    for (const [index, { card, w, h, notes }] of cards.entries()) {
      expect(notes).toEqual(['AI 视觉推测', '待打样确认']);
      for (const other of cards.slice(index + 1)) {
        expect(card.x + w <= other.card.x || other.card.x + other.w <= card.x
          || card.y + h <= other.card.y || other.card.y + other.h <= card.y).toBe(true);
      }
    }
  });

  it.each(['', '正文', '{"parts":[', 'null', '{"parts":{}}', '{"parts":[]}', '[null,{"x":0,"y":0}]', 'a'.repeat(65537)])(
    'explains unavailable results in Chinese without exposing raw data (case %#)', text => {
      expect(() => parseCmfAnnotations(text)).toThrow(/请|没有/);
    },
  );
});

describe('merge CMF marks as a single project change', () => {
  it('keeps manual marks and existing materials, reuses unambiguous BOM rows and supports one undo', () => {
    const project = fixture();
    const original = JSON.stringify(project);
    const suggestions = [
      { ...sample, name: '外壳', x: .9, y: .6 },
      { ...sample, name: '手工点附近', x: .205, y: .25 },
      { ...sample, name: '侧边 按键', x: .5, y: .4 },
      { ...sample, name: '底垫', x: .2, y: .85 },
      sample,
    ];
    const { project: next, added, firstPartId } = applyCmfAnnotations(project, 'front', suggestions);
    expect(JSON.stringify(project)).toBe(original);
    expect(added).toBe(3);
    expect(firstPartId).toBe('bom');
    expect(next.views[0].marks[0]).toBe(project.views[0].marks[0]);
    expect(next.views[1]).toBe(project.views[1]);
    expect(next.parts[1]).toBe(project.parts[1]);
    expect(next.materials[0]).toBe(project.materials[0]);
    expect(next.materials).toHaveLength(2);
    expect(next.parts[2]).toMatchObject({ id: 'blank', name: '底垫', code: 'A3', materialId: next.materials[1].id });
    expect(next.parts[3]).toMatchObject({ code: 'P-5', name: '旋钮', materialId: next.materials[1].id });
    expect(next.parts[3].note).toContain('待打样确认');
    expect(readCmfProject(JSON.stringify(next))).toEqual(next);
    const repeated = applyCmfAnnotations(next, 'front', suggestions);
    expect(repeated.added).toBe(0);
    expect(repeated.project).toBe(next);
    const history = recordProject(beginHistory(project), next);
    expect(recordProject(history, repeated.project)).toBe(history);
    const undo = stepHistory(history, 'undo');
    expect(undo.project).toBe(project);
    expect(stepHistory(undo, 'redo').project).toBe(next);
  });

  it('keeps layer coordinates local, even if the base photo has a mark at the same point', () => {
    const project = fixture();
    const mark = { ...sample, x: .2, y: .24 };
    const next = applyCmfAnnotations(project, 'front', [mark], 'layer');
    expect(next.project.views[0].marks[1]).toEqual({
      partId: next.firstPartId, point: { x: .2, y: .24 }, overlayId: 'layer',
    });
    expect(applyCmfAnnotations(next.project, 'front', [{ ...mark, name: '其他' }], 'layer').added).toBe(0);
    expect(applyCmfAnnotations(next.project, 'back', [mark]).firstPartId).toBe(next.firstPartId);
    expect(readCmfProject(JSON.stringify(next.project))).toEqual(next.project);
  });

  it('does not guess among duplicate BOM names or overwrite an existing note', () => {
    const project = fixture();
    project.parts.push({ ...project.parts[1], id: 'another', code: 'another' });
    project.parts[2].note = '原有工艺备注';
    const { project: next, added } = applyCmfAnnotations(project, 'front', [
      { ...sample, name: '侧边按键' }, { ...sample, name: '底垫', x: .35 },
    ]);
    expect(added).toBe(1);
    expect(next.parts[2].note).toBe('原有工艺备注');
    expect(next.views[0].marks[1].partId).toBe('blank');
  });

  it('revalidates direct input and rejects deleted images without falling back to a different layer', () => {
    const project = fixture();
    const unchanged = applyCmfAnnotations(project, 'front', [{ ...sample, y: NaN }, { ...sample, x: Infinity }]);
    expect(unchanged.project).toBe(project);
    expect(() => applyCmfAnnotations(project, 'gone', [sample])).toThrow(/视图/);
    expect(() => applyCmfAnnotations(project, 'front', [sample], 'missing')).toThrow(/叠图/);
    expect(() => buildCmfAnnotationPrompt(project, 'front', 'missing')).toThrow(/叠图/);
  });

  it('still annotates matching BOM parts at capacity without creating orphan materials', () => {
    const project = fixture();
    for (let i = project.parts.length; i < 1000; i++) {
      project.parts.push({ code: String(i), id: String(i), name: '部件' + i, materialId: null });
    }
    expect(() => applyCmfAnnotations(project, 'front', [sample])).toThrow(/1000/);
    const result = applyCmfAnnotations(project, 'front', [sample, { ...sample, x: .9, name: '侧边按键' }]);
    expect(result.added).toBe(1);
    expect(result.project.parts).toHaveLength(1000);
    expect(result.project.materials).toEqual(project.materials);
  });
});
