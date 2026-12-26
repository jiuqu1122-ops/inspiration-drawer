import { invoke } from '@tauri-apps/api/core';

type Source = 'colorkit' | 'cmf-kb';
type Reply = {
  isError?: boolean;
  structuredContent?: { result?: string };
  content?: { type: string; text?: string }[];
};

export async function fetchCmfReference(source: Source, action: string, args: {
  value?: string; library?: string; section?: string; category?: string; colors?: string[];
} = {}) {
  const reply = await invoke<Reply>('desktop_harness_capability', {
    request: { operation: 'mcp_reference', source, action, ...args },
  });
  if (reply.isError) throw new Error('服务暂时无法完成查询，请重试。');
  const value = reply.structuredContent?.result
    ?? reply.content?.filter(item => item.type === 'text').map(item => item.text ?? '').join('\n');
  if (!value?.trim()) throw new Error('服务返回了空内容，请重试。');
  return value;
}

export type ColorLibrary = { id: string; display: string; sections?: { name: string; count: number }[] };
export type ColorMatch = {
  color: { id: string; library: string; code: string; suffix?: string | null; hex: string; hex_source?: string; section?: string; display_name?: string };
  distance?: { de2000: number };
};
export const normalizeReferenceHex = (value: string) => {
  const hex = value.trim().replace(/^#/, '');
  return /^[\da-f]{6}$/i.test(hex) ? '#' + hex.toUpperCase() : '';
};
export function colorCode({ color }: ColorMatch) {
  const library = color.library.toUpperCase();
  const code = color.code.trim();
  const suffix = color.suffix?.trim();
  const fullCode = suffix && !code.toLowerCase().endsWith(suffix.toLowerCase()) ? `${code} ${suffix}` : code;
  return fullCode.toUpperCase().startsWith(library + ' ') ? fullCode : `${library} ${fullCode}`;
}
export const colorSource = (value?: string) => ({ official: '官方数据', measured: '实测数据', estimated: '估算色值' }[value ?? ''] ?? value);

export function readColorLibraries(text: string) {
  const { libraries } = JSON.parse(text) as { libraries?: ColorLibrary[] };
  if (!Array.isArray(libraries)) throw new Error('未能读取色库清单。');
  return libraries.filter(item => typeof item?.id === 'string' && typeof item.display === 'string').map(item => ({
    ...item, sections: Array.isArray(item.sections) ? item.sections.filter(section => typeof section?.name === 'string') : [],
  }));
}

function usableColor(color: ColorMatch['color']) {
  return typeof color?.hex === 'string' && /^#[\da-f]{6}$/i.test(color.hex)
    && typeof color.library === 'string' && !!color.library.trim() && typeof color.code === 'string' && !!color.code.trim()
    && [color.suffix, color.section, color.hex_source, color.display_name].every(field => field == null || typeof field === 'string');
}

export function readColorSearch(text: string): ColorMatch[] {
  const { items } = JSON.parse(text) as { items?: ColorMatch['color'][] };
  if (!Array.isArray(items)) throw new Error('未能读取色卡搜索结果。');
  return items.filter(usableColor).map(color => ({ color }));
}

export function readColorMatches(text: string) {
  const { results } = JSON.parse(text) as { results?: ColorMatch[] };
  if (!Array.isArray(results)) throw new Error('未能读取匹配色卡。');
  return results.filter(item => usableColor(item?.color) && Number.isFinite(item.distance?.de2000));
}

export const cmfReferenceCategories = {
  material: '材料', process: '工艺', finishing: '表面处理', color: '色彩',
  method: 'CMF 方法论', case: '产品案例', industry: '产业链趋势',
};
export type CmfReferenceCategory = keyof typeof cmfReferenceCategories;
export type KnowledgeHit = { id: string; category: string; title: string; confidence: string; summary: string };
export const needsSampling = (confidence: string, text = '') =>
  !/^high$/i.test(confidence) || /存疑|待验证|\[web\]/i.test(text);

export function readCmfCategories(text: string) {
  if (!/共\s*\d+\s*个词条/u.test(text)) throw new Error('未能读取知识库分类。');
  return new Map([...text.matchAll(/^\s*-\s*(\w+)[（(][^）)]+[）)]\s*[:：]\s*(\d+)/gmu)]
    .map(([, key, count]) => [key, Number(count)]));
}

export function readCmfSearch(text: string) {
  if (text.startsWith('无匹配词条')) return { total: 0, items: [] };
  const headings = [...text.matchAll(/^\[([^\]\n]+)\]\s+([^\n]+?)\s+\(id=([\w-]+),\s*confidence=([^\s)]+)\)/gmu)];
  if (!headings.length) throw new Error('未能读取搜索结果。');
  const items = headings.map((heading, index): KnowledgeHit => {
    const [, category, title, id, confidence] = heading;
    const block = text.slice(heading.index + heading[0].length, headings[index + 1]?.index);
    const summary = block.match(/^\s*摘要\s*[:：]\s*(.*)$/mu)?.[1]?.trim() ?? '';
    return { id, category, title: title.trim(), confidence, summary };
  });
  return { total: Number(text.match(/共匹配\s*(\d+)/u)?.[1] ?? items.length), items };
}

export function readCmfEntry(text: string, hit: KnowledgeHit) {
  if (/^(未找到|缺少参数|词条 .*文件不存在)/u.test(text)) throw new Error('该词条暂时不可用。');
  const meta = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n/u);
  const field = (name: string) => meta?.[1].match(new RegExp(`^${name}:\\s*([^\\r\\n]+)`, 'm'))?.[1]?.trim();
  return {
    title: field('title') ?? hit.title,
    confidence: field('confidence') ?? hit.confidence,
    body: text.slice(meta?.[0].length ?? 0).replace(/^\s*#\s+[^\n]+\n+/u, ''),
    related: (field('related')?.match(/[\w-]+/gu) ?? []).filter(id => id !== hit.id),
  };
}
