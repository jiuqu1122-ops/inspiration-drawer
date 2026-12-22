import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../model/chatTypes';
import {
  appendChatStreamBuffers,
  chatSteeringStepId,
  chatSteeringStepKey,
  createStreamingAssistantState,
  finalizeChatMessageState,
  formatChatDuration,
  upsertChatThinkingStep,
} from './chatThinkingRuntime';

const streamingMessage = (now = 1_000): ChatMessage => createStreamingAssistantState({
  id: 'assistant-1',
  conversationId: 'conversation-1',
  role: 'assistant',
  content: '',
  status: 'streaming',
  createdAt: now,
  attachments: [],
  toolCalls: [],
}, now);

describe('Chat thinking runtime', () => {
  it('keeps public progress separate from provider and tool churn, bounded and in order', () => {
    let state = streamingMessage();
    for (let i = 0; i < 80; i++) {
      state = upsertChatThinkingStep(state, 'progress-' + i, {
        type: 'progress', title: '任务进展', detail: '阶段 ' + i, status: 'completed',
      });
      for (let j = 0; j < 3; j++) state = upsertChatThinkingStep(state, 'round-' + i + '-' + j, {
        type: 'context', title: '模型回执', status: 'completed',
      });
    }
    const steps = state.thinkingSteps!;
    expect(steps.filter(step => step.type !== 'progress')).toHaveLength(24);
    expect(steps.filter(step => step.type === 'progress').map(step => step.detail)).toEqual([
      '阶段 0', ...Array.from({ length: 63 }, (_, i) => '阶段 ' + (17 + i)),
    ]);
    expect(steps[steps.length - 4]?.detail).toBe('阶段 79');
  });

  it('keeps admitted supplements and their first replies in order within both limits even with equal timestamps', () => {
    let state = streamingMessage();
    const progress = (n: number) => {
      state = upsertChatThinkingStep(state, 'progress-' + n, {
        type: 'progress', title: '任务进展', detail: '阶段 ' + n, status: 'completed',
      }, 1_200);
    };
    const received = (n: number) => {
      state = upsertChatThinkingStep(state, chatSteeringStepKey('chat-user-steering-' + n), {
        type: 'context', title: '已插入追加需求', status: 'completed',
      }, 1_200);
    };
    progress(0);
    progress(1);
    received(1);
    received(2);
    progress(2);
    progress(3);
    received(3);
    for (let n = 4; n < 100; n++) {
      state = upsertChatThinkingStep(state, 'receipt-' + n, { type: 'context', title: '回执', status: 'completed' }, 1_200);
      progress(n);
    }
    const steps = state.thinkingSteps!;
    expect(steps.filter(step => step.type !== 'progress')).toHaveLength(24);
    expect(steps.filter(step => step.type === 'progress')).toHaveLength(64);
    const marker = (n: number) => chatSteeringStepId(state.id, 'chat-user-steering-' + n);
    expect(steps.slice(0, 6).map(step => step.detail ?? step.id))
      .toEqual(['阶段 0', marker(1), marker(2), '阶段 2', marker(3), '阶段 4']);
    expect(steps[steps.length - 1]?.detail).toBe('阶段 99');
  });

  it('batches and appends interleaved reasoning and answer deltas independently', () => {
    const reasoning = appendChatStreamBuffers(streamingMessage(), { reasoning: '公开摘要 A' }, 2_000);
    expect(reasoning.reasoning).toBe('公开摘要 A');
    expect(reasoning.content).toBe('');
    expect(reasoning.reasoningStatus).toBe('streaming');

    const answer = appendChatStreamBuffers(reasoning, { content: '正文 A' }, 3_000);
    const interleaved = appendChatStreamBuffers(answer, {
      content: '正文 B',
      reasoning: '；摘要 B',
    }, 4_000);
    expect(interleaved.reasoning).toBe('公开摘要 A；摘要 B');
    expect(interleaved.content).toBe('正文 A正文 B');
    expect(interleaved.thinkingSteps?.some(step => step.title === '正在生成回答')).toBe(true);
  });

  it('tracks a tool from running to completed without leaking its parameters', () => {
    const running = upsertChatThinkingStep(streamingMessage(), 'tool-0', {
      type: 'search',
      title: '正在搜索素材库',
      detail: '正在等待工具结果',
      status: 'running',
    }, 2_000);
    const completed = upsertChatThinkingStep(running, 'tool-0', {
      type: 'search',
      title: '搜索素材库已完成',
      status: 'completed',
    }, 3_000);
    expect(completed.thinkingSteps?.slice(-1)[0]).toMatchObject({
      title: '搜索素材库已完成',
      status: 'completed',
      completedAt: 3_000,
    });
    expect(JSON.stringify(completed.thinkingSteps)).not.toContain('query');
  });

  it.each([
    ['completed', 'completed'],
    ['cancelled', 'cancelled'],
    ['error', 'error'],
  ] as const)('finishes all live steps when the message becomes %s', (messageStatus, stepStatus) => {
    const partial = appendChatStreamBuffers(streamingMessage(), { content: '保留的部分正文' }, 2_000);
    const finished = finalizeChatMessageState(partial, messageStatus, 5_000, '连接中断');
    expect(finished.content).toBe('保留的部分正文');
    expect(finished.status).toBe(messageStatus);
    expect(finished.thinkingSteps?.every(step => !['pending', 'running'].includes(step.status))).toBe(true);
    expect(finished.thinkingSteps?.slice(-1)[0]?.status).toBe(stepStatus);
    expect(finished.generationCompletedAt).toBe(5_000);
  });

  it('formats stable elapsed time without persisting timer ticks', () => {
    expect(formatChatDuration(1_000, 8_400)).toBe('7 秒');
    expect(formatChatDuration(1_000, undefined, 3_100)).toBe('2 秒');
  });
});
