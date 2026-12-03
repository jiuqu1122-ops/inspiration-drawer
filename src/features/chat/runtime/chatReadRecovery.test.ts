import { describe, expect, it } from 'vitest';
import type { ChatToolCall } from '../model/chatTypes';
import { collectReadRecovery, formatReadRecovery, readRecoveryMessages } from './chatReadRecovery';

function receipt(toolName: string, result: Record<string, unknown>, status: ChatToolCall['status'] = 'completed'): ChatToolCall {
  return { id: 'fixture', messageId: 'message', toolName, status, argumentsJson: '{}', resultJson: JSON.stringify(result), createdAt: 1 };
}
const batch = (extra: Record<string, unknown>) => receipt('read_chat_attachment', {
  attachmentId: 'one', fileName: '报告', coverage: 'sequential', firstNativePage: 1, lastNativePage: 2, nextCursor: null,
  text: '第二节要求冷藏。', ...extra,
});

describe('recovery evidence for interrupted research', () => {
  it('only a continuous read from the beginning can report completion', () => {
    const evidence = collectReadRecovery([batch({ firstNativePage: 7 }), batch({ attachmentId: 'two', coverage: 'from_section' })], false)!;
    expect(evidence.documents.map(doc => doc.complete)).toEqual([false, false]);
    expect(collectReadRecovery([batch({ nextCursor: 'next' }), batch({ firstNativePage: 3, lastNativePage: 4 })], false)?.documents[0].complete).toBe(true);
    expect(collectReadRecovery([batch({ encoding: 'hex' }), receipt('read_chat_attachment', { text: 'not read' }, 'error')], false)).toBeUndefined();
  });

  it('gives the model only excerpts from large bodies and makes that scope visible', () => {
    const body = '开始' + '数'.repeat(80000) + '末段';
    const evidence = collectReadRecovery([batch({ text: body, warnings: ['表格被扁平化'] }), batch({ attachmentId: 'two', text: '短文件内容' })], false)!;
    const material = readRecoveryMessages('审核', evidence)[1].content;
    expect(material).toContain('开始');
    expect(material).toContain('末段');
    expect(material).toContain('短文件内容');
    expect(material).toContain('表格被扁平化');
    expect(material.length).toBeLessThan(65000);
    expect(formatReadRecovery(evidence, '已整理。')).toContain('本次分析使用了已读内容的节选');
  });

  it('keeps web discovery leads separate from inspected source text', () => {
    const result = { title: '目录', url: 'https://example.org', snippet: '发现的线索', readStatus: 'discovery_only' };
    const evidence = collectReadRecovery([receipt('web_search', { results: [result] })], true)!;
    expect(evidence.searchStatus).toContain('1 条线索，尚未取得网页正文');
    expect(collectReadRecovery([batch({})])?.searchStatus).toBe('');
  });
});
