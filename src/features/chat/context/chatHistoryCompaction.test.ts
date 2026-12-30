import { describe, expect, it } from 'vitest';
import type { ChatMessage, ChatSummary } from '../model/chatTypes';
import { checkedChatSummary, planChatHistorySummary } from './chatHistoryCompaction';
import { estimateRuntimeContextTokens } from './runtimeContextEngine';

const message = (id: string, role: ChatMessage['role'], content: string): ChatMessage => ({
  conversationId: 'c', id, role, content, createdAt: 1, status: 'completed', attachments: [], toolCalls: [],
});
const prior = (throughMessageId: string, summary: string): ChatSummary => ({
  conversationId: 'c', summary, throughMessageId, updatedAt: 1,
});
const small = { contextTokens: 32_000, reservedTokens: 12_000, latestTokens: 150, model: 'small' };
const tail = [message('last-q', 'user', '保留这轮'), message('last-a', 'assistant', '最新答复')];

describe('desktop history pressure and boundaries', () => {
  it('rechecks the selected model and protects a complete recent turn even with just two long turns', () => {
    const history = [message('first', 'user', '原始条件' + '中'.repeat(18_000) + '尾部修正'),
      message('answer', 'assistant', '已完成'), ...tail];
    expect(planChatHistorySummary(history, null, { ...small, model: 'large', contextTokens: 200_000 })).toBeUndefined();
    const plan = planChatHistorySummary(history, null, small)!;
    expect(plan.messages.map(m => m.id)).toEqual(['first', 'answer']);
    expect(plan.requestMessages[1].content).toContain('原始条件');
    expect(plan.requestMessages[1].content).toContain('尾部修正');
    expect(plan.requestMessages[1].content).not.toContain('最新答复');
    expect(planChatHistorySummary(tail, null, small)).toBeUndefined();
  });

  it('summarizes a single complete previous exchange only when keeping it would exceed the new turn budget', () => {
    const history = [message('q', 'user', '甲'.repeat(18_000)), message('a', 'assistant', '上轮答复')];
    expect(planChatHistorySummary(history, null, small)).toBeUndefined();
    expect(planChatHistorySummary(history, null, small, true)).toBeUndefined();
    const hard = { ...small, latestTokens: 4_000 };
    const plan = planChatHistorySummary(history, null, hard)!;
    expect(plan.messages.map(item => item.id)).toEqual(['q', 'a']);
    expect(plan.requestMessages[1].content).toContain(history[0].content);
    expect(estimateRuntimeContextTokens(plan.requestMessages)).toBeLessThanOrEqual(hard.contextTokens - hard.reservedTokens);
    expect(planChatHistorySummary([history[0], message('chat-user-steering-1', 'user', '继续')], null, hard)).toBeUndefined();
  });

  it('prices manual summary requests against the active model too, with no 24k ceiling', () => {
    const history = [message('q', 'user', '甲'.repeat(29_000)), message('a', 'assistant', '首轮答复'), ...tail];
    expect(() => planChatHistorySummary(history, null, small, true)).toThrow('未提交摘要请求');
    const large = { ...small, contextTokens: 120_000, latestTokens: 0 };
    expect(planChatHistorySummary(history, null, large)).toBeUndefined();
    expect(planChatHistorySummary(history, null, large, true)?.messages.map(item => item.id)).toEqual(['q', 'a']);
  });

  it('keeps the persisted cursor after steering, checks measured chunks and never sends the same prefix twice', () => {
    const history = [message('old', 'assistant', 'archived'), message('q1', 'user', '甲'.repeat(12_000)),
      message('a1', 'assistant', 'done'), message('chat-user-steering-1', 'user', '改成钛色'),
      message('q2', 'user', '乙'.repeat(18_000)), message('a2', 'assistant', 'done'), ...tail];
    const first = planChatHistorySummary(history, prior('old', '前置决定'), small)!;
    expect(first.partial).toBe(true);
    expect(first.messages.map(m => m.id)).toEqual(['q1', 'a1', 'chat-user-steering-1']);
    const text = first.requestMessages[1].content;
    expect(text).toContain('前置决定');
    expect(text.indexOf('改成钛色')).toBeLessThan(text.indexOf('done'));
    expect(text).not.toMatch(/archived|乙/);
    const second = planChatHistorySummary(history, prior('chat-user-steering-1', '钛色'), small)!;
    expect(second.messages.map(m => m.id)).toEqual(['q2', 'a2']);
    for (const part of [first, second]) {
      expect(estimateRuntimeContextTokens(part.requestMessages)).toBeLessThanOrEqual(20_000);
    }
    expect(planChatHistorySummary(history, prior('missing', 'stale'), small)).toBeUndefined();
  });

  it('never shortens an indivisible turn or advances its cursor when it cannot fit', () => {
    const content = '起始要求' + '精密'.repeat(60_000) + '最终要求';
    const history = [message('q', 'user', content), message('a', 'assistant', '收到'), ...tail];
    expect(() => planChatHistorySummary(history, null, small)).toThrow('未提交摘要请求');
    expect(history[0].content).toBe(content);
  });

  it('preserves stable asset references even when the summary omits them, without forwarding binary previews', () => {
    const question = message('q', 'user', '产品'.repeat(9_000));
    question.attachments = [{ id: 'attachment-X', messageId: 'q', type: 'image', path: 'data:image/png;base64,PRIVATE', createdAt: 1 }];
    const answer = message('a', 'assistant', '已生成');
    answer.toolCalls = [{
      id: 'tool', messageId: 'a', toolName: 'generate_image', argumentsJson: '{}', status: 'completed', createdAt: 1,
      resultJson: JSON.stringify({ media: [{ id: 'media-X', assetId: 'asset-X', type: 'image',
        url: 'https://fixture.test/render?signature=PRIVATE', thumbnail: 'data:image/png;base64,PRIVATE' }] }),
    }];
    const plan = planChatHistorySummary([question, answer, ...tail], null, small)!;
    const saved = checkedChatSummary('当前决定为白色。', null, plan, 'stop');
    for (const text of [saved, plan.requestMessages[1].content]) {
      expect(text).toContain('attachment-X');
      expect(text).toContain('asset-X');
      expect(text).toContain('media-X');
      expect(text).not.toContain('PRIVATE');
    }
    expect(checkedChatSummary('现已改用钛色。', prior('a', saved), { ...plan, messages: tail })).toContain('asset-X');
  });

  it('rejects unfinished, expanding and readback-truncated summaries', () => {
    const plan = planChatHistorySummary([message('q', 'user', '甲'.repeat(18_000)), message('a', 'assistant', '好'), ...tail], null, small)!;
    expect(() => checkedChatSummary('半句', null, plan, 'length')).toThrow('完整');
    expect(() => checkedChatSummary('超'.repeat(100), null, { ...plan, sourceTokens: 85 })).toThrow('缩短');
    expect(() => checkedChatSummary('x'.repeat(8_001), null, plan)).toThrow('缩短');
  });
});
