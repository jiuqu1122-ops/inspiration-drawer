import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CmfMaterialLibrary } from './CmfMaterialLibrary';
import { libraryKey, readLibrary, sampleGroups, swatchHex, toggleFavorite, usedSamples } from './cmfLibraryModel';
import { assignSample } from './cmfData';
import { newCmfProject, type CmfMaterial } from './cmfProject';

const material: CmfMaterial = { id: 'used', name: '侧盖', color: '茶色', material: 'PC', finish: '高光' };

function storage(values: Record<string, string> = {}) {
  vi.stubGlobal('localStorage', { getItem: (key: string) => values[key] ?? null });
}

afterEach(() => vi.unstubAllGlobals());

describe('CMF material library', () => {
  it('keeps edited and custom legacy samples and only adds the new preset categories', () => {
    const edited = { ...material, id: 'cmf-sample-0', category: '自定义', hex: '#b28467' };
    const custom = { ...edited, id: 'custom', name: '试样' };
    storage({ 'drawer.cmf.material-library.v1': JSON.stringify([edited, custom]) });
    const migrated = readLibrary();
    expect(migrated.slice(0, 2)).toEqual([edited, custom]);
    expect(migrated.slice(2).map(sample => sample.category)).toEqual(['玻璃', '硅胶', '皮革', '织物']);
    const saved = toggleFavorite(migrated, edited, false).filter(item => item.category !== '玻璃');
    storage({ [libraryKey]: JSON.stringify(saved) });
    expect(readLibrary()).toEqual(saved);
    expect(readLibrary()[0].favorite).toBe(true);
    storage({ [libraryKey]: '[]' });
    expect(readLibrary()).toEqual([]);
  });

  it('skips malformed entries without losing usable samples and falls back when storage is blocked', () => {
    const custom = { ...material, category: '树脂' };
    storage({ [libraryKey]: JSON.stringify([null, {}, { ...custom, hex: 'invalid' }, custom, custom]) });
    expect(readLibrary()).toEqual([custom]);
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); } });
    const defaults = readLibrary();
    expect(defaults).toHaveLength(10);
    expect(new Set(defaults.map(sample => sample.id)).size).toBe(10);
  });

  it('combines category filtering with case-insensitive keyword, process and hex search', () => {
    storage();
    const samples = readLibrary();
    expect(sampleGroups(samples, '  pc  vdi 24 ', '塑料', false)[0][1]).toEqual([samples[0]]);
    expect(sampleGroups(samples, 'pc', '金属', false)).toEqual([]);
    expect(sampleGroups(samples, '织物 #465972', '', false)[0][1][0].material).toBe('涤纶');
  });

  it('reuses the original project specification during batch application even with a missing HEX', () => {
    const materials = [material, { ...material, id: 'same' }, { ...material, id: 'other', finish: '哑光' }];
    const used = usedSamples(materials, []);
    expect(used.map(sample => sample.id)).toEqual(['used', 'other']);
    expect(swatchHex(used[0])).toBeUndefined();
    expect(swatchHex({ ...material, color: '#b28467' })).toBe('#b28467');
    const parts = ['a', 'b'].map(id => ({ id, name: id, code: id, materialId: null }));
    const project = { ...newCmfProject(), parts, materials };
    const applied = assignSample(project, new Set(['a', 'b']), used[0], 'extra');
    expect(applied.parts.map(part => part.materialId)).toEqual(['used', 'used']);
    expect(applied.materials).toBe(materials);
  });

  it('saves a project favorite independently and never duplicates it when toggled again', () => {
    const [used] = usedSamples([material], []);
    const saved = toggleFavorite([], used, true);
    expect(saved[0].id).not.toBe(material.id);
    expect(saved[0].favorite).toBe(true);
    expect(saved[0].hex).toBeUndefined();
    const unstarred = toggleFavorite(saved, usedSamples([material], saved)[0], true);
    expect(unstarred).toEqual([{ ...saved[0], favorite: false }]);
    expect(toggleFavorite(unstarred, usedSamples([material], unstarred)[0], true)).toEqual(saved);
    expect(material).not.toHaveProperty('favorite');
  });

  it('mounts the full scene library without merging supplied recipes into a user library', () => {
    storage({ [libraryKey]: '[]' });
    const html = renderToStaticMarkup(<CmfMaterialLibrary canApply preferScenes onSampleDrag={vi.fn()} apply={vi.fn()}/>);
    expect(html).toContain('室内空间');
    expect(html).toContain('洗手台台面');
    expect(html.match(/<canvas /g)).toHaveLength(66);
    expect(html.match(/draggable="true"/g)).toHaveLength(66);
    expect(readLibrary()).toEqual([]);
  });

  it('keeps draggable samples when no part is selected and the optional batch version click-only', () => {
    storage();
    const sheet = renderToStaticMarkup(<CmfMaterialLibrary current={material} projectMaterials={[material]}
      canApply={false} onSampleDrag={vi.fn()} apply={vi.fn()}/>);
    expect(sheet).toContain('将当前材质存入库');
    expect(sheet).toContain('工程<small>1</small>');
    expect(sheet).toContain('收藏样本 雾青 · 磨砂');
    expect(sheet).toContain('background-color:#b7cbca');
    expect(sheet.match(/draggable="true"/g)).toHaveLength(10);
    expect(sheet.match(/disabled=""/g)).toHaveLength(10);
    const batch = renderToStaticMarkup(<CmfMaterialLibrary canApply apply={vi.fn()}/>);
    expect(batch).not.toContain('draggable="true"');
    expect(batch).not.toContain('disabled=""');
    expect(batch).not.toContain('工程<small>');
    expect(batch).toContain('应用 靛蓝 · 斜纹');
  });
});
