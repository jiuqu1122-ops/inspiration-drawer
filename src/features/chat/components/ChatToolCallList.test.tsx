import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage, ChatToolCall } from '../model/chatTypes';
import { ChatToolCallList } from './ChatToolCallList';
import { ChatThinkingPanel } from './ChatThinkingPanel';
import { ChatMessage as MessageView } from './ChatMessage';

const base: ChatMessage = { id: 'assistant-test', conversationId: 'timeline', role: 'assistant', content: '我会先查看文件。', status: 'completed', createdAt: 1_000, attachments: [], toolCalls: [] };
const call = (n: number, status: ChatToolCall['status'] = 'completed'): ChatToolCall => ({
  id: `call-${n}`, messageId: base.id, toolName: 'local_project', argumentsJson: JSON.stringify({ operation: 'run', command: `Get-Item file${n}.txt` }),
  resultJson: status === 'error' ? '{"error":"fixture error"}' : null, status, createdAt: 1_000 + n,
});

const trace = (calls: ChatToolCall[], status: ChatMessage['status'] = 'completed') => renderToStaticMarkup(<ChatThinkingPanel message={{ ...base, toolCalls: calls, status }} />);

describe('共享的对话执行记录', () => {
  it('终态只显示一行摘要，不渲染工具卡或原始参数', () => {
    const html = trace([call(0), call(1, 'error'), call(2, 'error'), call(3, 'error')]);
    expect(html).toContain('4 步'); expect(html).not.toContain('项失败'); expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('chat-trace__steps'); expect(html).not.toContain('Get-Item');
  });
  it('执行中以当前命令为标题并显示步骤，等待确认时不重复授予权限', () => {
    const html = trace([call(0), call(1, 'running')], 'streaming');
    expect(html).toContain('正在运行'); expect(html).toContain('Get-Item file1.txt'); expect(html).toContain('aria-expanded="true"');
    expect(html.match(/class="chat-trace__item"/g)).toHaveLength(2);
    const awaiting = trace([call(0, 'awaiting-approval')], 'streaming');
    expect(awaiting).toContain('等待确认'); expect(awaiting).not.toMatch(/>(?:允许(?:一次)?|拒绝)</);
  });
  it('执行记录保留检查与搜索各自的失败原因', () => {
    const theme = { ...call(1, 'error'), toolName: 'apply_drawer_theme',
      resultJson: JSON.stringify({ error: 'Error: 浅色配色的文字或强调色对比度不足，请提高前景和底色之间的对比度。' }) };
    const validation = { ...call(2, 'error'), toolName: 'schedule_create',
      resultJson: JSON.stringify({ outcome: 'needs_adjustment', error: '请填写运行日期。' }) };
    const network = { ...call(3, 'error'), toolName: 'web_search', resultJson: '{"error":"网络连接超时"}' };
    const summary = trace([theme, validation, network]);
    expect(summary).toContain('3 步');
    expect(summary).not.toContain('项失败');
    const steps = renderToStaticMarkup(<ChatToolCallList message={{ ...base, toolCalls: [theme, validation, network] }} />);
    expect(steps.match(/data-state="attempted"/g)).toHaveLength(3);
    for (const detail of ['对比度不足', '请填写运行日期', '网络连接超时']) expect(steps).toContain(detail);
  });
  it('同一回执只显示一次；按实际发生顺序排列，而非重复运行时的工具状态', () => {
    const message = { ...base, toolCalls: [call(2), call(1)], thinkingSteps: [
      { id: 'tool-1', title: '重复的状态描述', type: 'tool' as const, status: 'completed' as const, startedAt: 1_001 },
    ] };
    const html = renderToStaticMarkup(<ChatToolCallList message={message} />);
    expect(html.indexOf('file1.txt')).toBeLessThan(html.indexOf('file2.txt')); expect(html).not.toContain('重复的状态描述');
    expect(html).not.toContain('fixture error');
  });
  it('执行记录只放在助理正文之后，不在正文前后各放一份', () => {
    const html = renderToStaticMarkup(<MessageView message={{ ...base, toolCalls: [call(0)] }} />);
    expect(html.match(/class="chat-trace"/g)).toHaveLength(1); expect(html.indexOf(base.content)).toBeLessThan(html.indexOf('class="chat-trace"'));
    expect(html).not.toContain('chat-tool-call-group');
  });
});

describe('Rhino comparison steps in a long history', () => {
  const viewport = (index: number, toolName: string) => ({
    ...call(index), toolName, resultJson: JSON.stringify({ rhinoStepPreview: { version: 1, count: 1 } }),
  });

  it('shows marked preview cards in order even when the full trace is collapsed', () => {
    const calls = Array.from({ length: 42 }, (_, index) => call(index));
    calls[2] = viewport(2, 'rhino_review_viewport');
    calls[28] = viewport(28, 'rhino_native_get_viewport_image');
    calls[41] = call(41, 'awaiting-approval');
    const message = { ...base, toolCalls: calls.reverse() };
    const html = renderToStaticMarkup(<ChatToolCallList message={message} previewsOnly />);
    expect(html).toContain('aria-label="Rhino 视口预览"');
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
    expect(html.indexOf('对照 Rhino 视口与参考图')).toBeLessThan(html.indexOf('查看 Rhino 视口'));
    expect(html).not.toMatch(/Get-Item|等待确认/);

    const full = renderToStaticMarkup(<ChatToolCallList message={message} />);
    expect(full.match(/class="chat-trace__item"/g)).toHaveLength(42);
    expect(full.match(/class="chat-tool-receipt__label">(?:对照 Rhino 视口与参考图|查看 Rhino 视口)</g)).toHaveLength(2);
    expect(full).toContain('等待确认');
    expect(full).not.toMatch(/>(?:允许(?:一次)?|拒绝)</);
  });

  it('leaves unmarked, failed and unrelated receipts in ordinary history', () => {
    const calls = [{ ...call(0), toolName: 'rhino_review_viewport', resultJson: '{"viewportImageCount":2}' },
      viewport(1, 'rhino_native_g1_solve_graph'),
      { ...viewport(2, 'rhino_native_get_viewport_image'), status: 'error' as const }];
    expect(renderToStaticMarkup(<ChatToolCallList message={{ ...base, toolCalls: calls }} previewsOnly />)).toBe('');
  });
});
