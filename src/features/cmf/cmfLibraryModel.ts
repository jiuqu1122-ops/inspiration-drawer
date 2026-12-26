import type { CmfMaterial } from './cmfProject';

export type CmfSample = CmfMaterial & { category: string; favorite?: boolean };
export const libraryKey = 'drawer.cmf.material-library.v2';
const previousKey = 'drawer.cmf.material-library.v1';
export const validHex = /^#[a-f0-9]{6}$/i;

const originalPresets: CmfSample[] = [
  ['塑料', '炭黑 · 细磨砂', '炭黑', '#242629', 'PC + ABS', '细磨砂 VDI 24'],
  ['塑料', '暖白 · 细磨砂', '暖白', '#e9e5da', 'PC', '细磨砂 VDI 21'],
  ['金属', '深灰 · 阳极氧化', '深灰', '#676a6a', '铝合金 6063', '喷砂 + 阳极氧化'],
  ['金属', '本色 · 拉丝', '不锈钢本色', '#c2c4c4', '不锈钢 304', '拉丝'],
  ['涂层', '石墨 · 软触', '石墨黑', '#303132', 'PC', '软触漆'],
  ['涂层', '珍珠白 · 高光', '珍珠白', '#f2f0ea', 'PC', '喷涂 + UV 高光'],
].map(([category, name, color, hex, material, finish], i) =>
  ({ id: 'cmf-sample-' + i, category, name, color, hex, material, finish }));

const newPresets: CmfSample[] = [
  ['glass', '玻璃', '雾青 · 磨砂', '雾青', '#b7cbca', '钢化玻璃', '单面蒙砂'],
  ['silicone', '硅胶', '苔绿 · 细纹', '苔绿', '#748477', '液态硅胶', '模内细纹'],
  ['leather', '皮革', '栗棕 · 荔枝纹', '栗棕', '#90593f', '牛皮', '荔枝纹压花'],
  ['fabric', '织物', '靛蓝 · 斜纹', '靛蓝', '#465972', '涤纶', '斜纹织造'],
].map(([key, category, name, color, hex, material, finish]) =>
  ({ id: 'cmf-sample-' + key, category, name, color, hex, material, finish }));

function readSamples(key: string): CmfSample[] | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (!Array.isArray(value)) return;
    const seen = new Set<string>();
    return value.filter(sample => {
      if (!sample || !['id', 'category', 'name', 'color', 'material', 'finish'].every(k => typeof sample[k] === 'string')
        || (sample.hex !== undefined && (typeof sample.hex !== 'string' || !validHex.test(sample.hex)))
        || (sample.favorite !== undefined && typeof sample.favorite !== 'boolean') || seen.has(sample.id)) return false;
      seen.add(sample.id);
      return true;
    });
  } catch { return; }
}

export function readLibrary(): CmfSample[] {
  const current = readSamples(libraryKey);
  if (current) return current;
  // A previous library is a complete snapshot, including edits and intentional removals.
  const previous = readSamples(previousKey) ?? originalPresets;
  const ids = new Set(previous.map(sample => sample.id));
  return [...previous, ...newPresets.filter(sample => !ids.has(sample.id))];
}

export function swatchHex(sample: CmfMaterial) {
  return sample.hex ?? (validHex.test(sample.color) ? sample.color : undefined);
}

// Match assignSample's fields. A display fallback must never become an actual project HEX value.
export function materialKey({ name, color, hex, material, finish }: CmfMaterial) {
  return JSON.stringify([name, color, hex, material, finish]);
}

export function usedSamples(materials: readonly CmfMaterial[], library: readonly CmfSample[]) {
  const known = new Map<string, CmfSample>();
  for (const sample of library) {
    const key = materialKey(sample);
    if (!known.has(key) || sample.favorite) known.set(key, sample);
  }
  const used = new Map<string, CmfSample>();
  for (const source of materials) {
    const key = materialKey(source);
    if (used.has(key)) continue;
    const { id, name, color, material, finish, hex } = source;
    const stored = known.get(key);
    used.set(key, { id, name, color, material, finish, hex, category: stored?.category ?? '自定义', favorite: stored?.favorite });
  }
  return [...used.values()];
}

export function toggleFavorite(items: CmfSample[], sample: CmfSample, fromProject: boolean): CmfSample[] {
  const key = materialKey(sample);
  if (fromProject && sample.favorite) {
    return items.map(item => item.favorite && materialKey(item) === key ? { ...item, favorite: false } : item);
  }
  const saved = fromProject ? items.find(item => materialKey(item) === key) : sample;
  if (!saved) return [{ ...sample, id: crypto.randomUUID(), favorite: true }, ...items];
  return items.map(item => item.id === saved.id ? { ...item, favorite: !item.favorite } : item);
}

export function sampleGroups(samples: CmfSample[], query: string, category: string, fromProject: boolean) {
  const groups = new Map<string, CmfSample[]>();
  const keywords = query.toLowerCase().trim().split(/\s+/);
  for (const sample of samples) {
    if (category && sample.category !== category) continue;
    const text = [sample.category, sample.name, sample.material, sample.finish, sample.color, sample.hex].join(' ').toLowerCase();
    if (!keywords.every(word => text.includes(word))) continue;
    const title = fromProject ? '工程已用' : sample.category;
    const group = groups.get(title) ?? [];
    group.push(sample);
    groups.set(title, group);
  }
  return [...groups];
}
