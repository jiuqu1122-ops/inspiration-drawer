import { describe, expect, it } from 'vitest';
import { materialKey, validHex, type CmfSample } from './cmfLibraryModel';
import { materialTexture, filterSceneSamples, sceneGroups, sceneSamples } from './cmfSceneCatalog';

describe('CMF scene catalogue', () => {
  it('recovers sample textures from project material fields without persisting catalogue metadata', () => {
    for (const { id, name, color, material, finish, texture } of sceneSamples) {
      expect(materialTexture({ id, name, color, material, finish }), name).toBe(texture);
    }
  });

  it('keeps stable, distinct sample IDs and material identities in each scene', () => {
    const samples: readonly CmfSample[] = sceneSamples;
    expect(new Set(samples.map(sample => sample.id)).size).toBe(samples.length);
    expect(new Set(samples.map(materialKey)).size).toBe(samples.length);
    expect(new Set(sceneGroups.map(group => group.id)).size).toBe(sceneGroups.length);
    expect(new Set(sceneSamples.map(sample => sample.scene))).toEqual(new Set(sceneGroups.map(group => group.id)));
    expect(sceneGroups.map(group => group.name)).toEqual(expect.arrayContaining([
      '手机', '消费电子', '家电', '灯具', '耳机', '汽车内饰', '美妆包装', '家具', '室内空间', '商业展陈', '户外设施',
    ]));
    for (const group of sceneGroups) {
      expect(group.description.trim()).not.toBe('');
      const examples = filterSceneSamples('', group.id, '');
      expect(examples.length).toBeGreaterThanOrEqual(5);
      expect(new Set(examples.map(sample => sample.finish)).size).toBeGreaterThanOrEqual(5);
    }
  });

  it('includes a usable swatch, application, advice and knowledge provenance for each sample', () => {
    for (const sample of sceneSamples) {
      expect(sample.id).toMatch(/^cmf-scene-[a-z-]+$/);
      expect(sample.hex).toMatch(validHex);
      for (const field of ['name', 'material', 'color', 'finish', 'category', 'texture', 'part', 'note'] as const) {
        expect(sample[field].trim()).not.toBe('');
      }
      expect(sample.reference).toMatch(/^[a-z]+-[a-z0-9-]+$/);
      expect(['high', 'medium', 'low']).toContain(sample.confidence);
      expect(sample.sources.length).toBeGreaterThan(0);
      expect(sample.sources.every(source => Number.isInteger(source) && source >= 0)).toBe(true);
    }
  });

  it('matches scene names and every search term across part, process, colour and material', () => {
    expect(filterSceneSamples(' 耳机  ｌＳＲ ，注塑 ', '', '').map(s => s.part)).toEqual(['入耳式耳塞套']);
    expect(filterSceneSamples('手机 拉丝 阳极', '', '金属').map(s => s.part)).toEqual(['手机中框']);
    expect(filterSceneSamples('pc+abs 软触', 'electronics', '')).toMatchObject([{ part: '游戏手柄握把' }]);
    expect(filterSceneSamples('#7398bd 潮汐蓝', '', '')).toMatchObject([{ part: '玻璃后盖' }]);
    expect(filterSceneSamples('手机 皮革', 'phone', '玻璃')).toEqual([]);
    expect(filterSceneSamples('耳机', 'beauty', '')).toEqual([]);
  });

  it('combines environment and category filters, with empty filters preserving catalogue order', () => {
    expect(filterSceneSamples('  ', '', '')).toEqual(sceneSamples);
    expect(filterSceneSamples('', '', '石材')).toEqual(sceneSamples.filter(item => item.category === '石材'));
    for (const term of ['墙面', '地面', '台面']) {
      expect(filterSceneSamples(term, 'interior', '').length).toBeGreaterThan(0);
    }
    expect(filterSceneSamples('台面 大理石', 'interior', '石材')).toMatchObject([{ part: '洗手台台面' }]);
    expect(filterSceneSamples('台面', 'interior', '织物')).toEqual([]);
    expect(filterSceneSamples('', 'missing', '')).toEqual([]);
  });
});
