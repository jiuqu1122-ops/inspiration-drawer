import { describe, expect, it } from 'vitest';
import { needsSampling, normalizeReferenceHex, readCmfCategories, readCmfEntry, readCmfSearch, readColorMatches } from './cmfReference';

describe('CMF reference tool results', () => {
  it('parses categories, search results and linked terms from the knowledge service', () => {
    expect([...readCmfCategories('共 82 个词条：\n- material（材料）: 10\n- finishing（表面处理）: 9')])
      .toEqual([['material', 10], ['finishing', 9]]);
    const { total, items } = readCmfSearch([
      '共匹配 16 条，显示前 2 条：', '[表面处理] 阳极氧化 (id=fin-anodizing, confidence=high)',
      '  路径: knowledge/03-surface-finishing/fin-anodizing.md', '  摘要: 铝材表面技术。[82]',
      '[材料] 铝合金 (id=mat-aluminum, confidence=medium)', '  摘要: 示例。[web]',
    ].join('\n'));
    expect(total).toBe(16);
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({ title: '阳极氧化', category: '表面处理', id: 'fin-anodizing', confidence: 'high', summary: '铝材表面技术。[82]' });
    const entry = readCmfEntry('---\ntitle: 阳极氧化\nconfidence: low\nrelated: [mat-aluminum]\n---\n# 阳极氧化\n\n## 原理\n[82]', items[0]);
    expect(entry).toEqual({ title: '阳极氧化', confidence: 'low', related: ['mat-aluminum'], body: '## 原理\n[82]' });
    expect(needsSampling(items[1].confidence, items[1].summary)).toBe(true);
    expect(needsSampling('high', '网页资料 [web]')).toBe(true);
    expect(needsSampling('high', items[0].summary)).toBe(false);
  });

  it('normalizes hex input and only shows usable color matches', () => {
    expect(normalizeReferenceHex(' 40688a ')).toBe('#40688A');
    expect(normalizeReferenceHex('#406')).toBe('');
    const hit = { color: { id: 'coloro:COLORO1194119', library: 'coloro', code: '119-41-19', hex: '#3F698E' }, distance: { de2000: .94 } };
    expect(readColorMatches(JSON.stringify({ results: [hit, { ...hit, color: { ...hit.color, hex: 'red' } }] }))).toEqual([hit]);
  });
});
