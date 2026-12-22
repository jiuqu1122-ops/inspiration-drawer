import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage, ChatThinkingStep } from '../model/chatTypes';
import { chatTurnOrder } from '../model/chatTurnOrder';
import { chatSteeringStepId } from '../runtime/chatThinkingRuntime';
import { ChatMessageList } from './ChatMessageList';

const user = (id: string, content: string, createdAt: number): ChatMessage => ({
  id, role: 'user', conversationId: 'test', status: 'completed', content, createdAt, toolCalls: [], attachments: [],
});
const initial = user('user', '请检查工作区', 1);
const note = user('chat-user-steering-one', '也检查附件', 4);
const another = user('chat-user-steering-two', '进度如何', 10);
const progress = (startedAt: number, detail: string): ChatThinkingStep => ({
  id: 'progress-' + startedAt, type: 'progress', status: 'completed', title: '任务进展', detail, startedAt,
});
const marker = (item: ChatMessage, startedAt: number): ChatThinkingStep => ({
  id: chatSteeringStepId('assistant', item.id), type: 'context', status: 'completed', title: '已插入追加需求', startedAt,
});
const assistant: ChatMessage = {
  ...user('assistant', '已完成核对。', 2), role: 'assistant',
  thinkingSteps: [
    progress(3, '我先核对工作区。'), progress(5, '前一个请求正在收尾。'),
    marker(note, 6), progress(6, '我也会核对附件。'), progress(9, '正在逐项比较。'),
    marker(another, 11), progress(12, '已经比对了一半。'), progress(15, '正在整理差异。'),
  ],
  toolCalls: [3, 7, 8, 13, 14].map(n => ({
    id: 'call-' + n, messageId: 'assistant', toolName: 'read', argumentsJson: '{}', resultJson: '{}',
    status: 'completed', createdAt: n,
  })),
};
const render = (...messages: ChatMessage[]) => renderToStaticMarkup(<ChatMessageList messages={chatTurnOrder(messages)}
  visible loading={false} loadingOlder={false} hasMore={false} onLoadOlder={() => {}} onRetry={() => {}} />);

function onceInOrder(html: string, ...values: string[]) {
  let last = -1;
  for (const value of values) {
    const position = html.indexOf(value);
    expect(position, value).toBeGreaterThan(last);
    expect(html.lastIndexOf(value), value).toEqual(position);
    last = position;
  }
}

describe('supplements in the execution timeline', () => {
  it('keeps live notes at send time among receipts and public progress', () => {
    const html = render(initial, { ...assistant, content: '', status: 'streaming' }, note, another);
    onceInOrder(html, initial.content, '我先核对工作区', note.content, '前一个请求正在收尾', '我也会核对附件',
      '正在逐项比较', another.content, '已经比对了一半', '正在整理差异');
    expect(html).not.toContain('已插入追加需求');
    expect(html.match(/chat-trace__group/g)).toHaveLength(2);
  });

  it.each(['completed', 'error', 'cancelled'] as const)('keeps the first public replies and one final answer after %s', status => {
    const html = render(initial, { ...assistant, status }, note, another);
    onceInOrder(html, initial.content, 'aria-label="执行记录"', '我先核对工作区', note.content, '我也会核对附件',
      another.content, '已经比对了一半', assistant.content);
    expect(html).not.toMatch(/前一个请求正在收尾|正在逐项比较|正在整理差异|读取工作区文件/);
    expect(html.match(/重新生成/g)).toHaveLength(1);
  });

  it('keeps both notes in a batch, with a shared public response only once, and falls back to time for older records', () => {
    const sameBatch = { ...another, createdAt: 5 };
    for (const markers of [[], [marker(note, 6), marker(sameBatch, 6)]]) {
      const html = render(initial, { ...assistant, thinkingSteps: [
        ...markers, progress(7, '两项都在检查中。'), progress(8, '我继续检查。'),
      ] }, note, sameBatch);
      onceInOrder(html, initial.content, note.content, another.content, '两项都在检查中', assistant.content);
      expect(html).not.toContain('我继续检查。');
    }
  });

  it('leaves a direct answer and unpaired paged notes visible without inventing replies', () => {
    const direct = { ...assistant, toolCalls: [], thinkingSteps: [] };
    const orphan = { ...another, conversationId: 'different' };
    const html = render(initial, direct, note, orphan);
    onceInOrder(html, initial.content, note.content, assistant.content, orphan.content);
    expect(html).not.toContain('执行记录');
  });
});
