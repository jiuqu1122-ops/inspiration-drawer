import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage as Message } from '../model/chatTypes';
import type { ChatTask } from '../tools/chatTaskPlan';
import { ChatMessage } from './ChatMessage';
import { ChatTaskPlan } from './ChatTaskPlan';

const steps: ChatTask[] = ['整理资料', '编写报告', '保存副本'].map(content => ({ content, status: 'completed' }));
const plan = (status: Message['status'], todos = steps): Message => ({
  id: 'm', conversationId: 'report', role: 'assistant', content: '报告副本已保存。', status, createdAt: 1,
  attachments: [], toolCalls: [{
    id: 'plan', messageId: 'm', toolName: 'todo_write', status: 'completed', createdAt: 2,
    argumentsJson: '{}', resultJson: JSON.stringify({ todos }),
  }],
});
const render = (message: Message) => renderToStaticMarkup(<ChatTaskPlan message={message} />);

describe('task plan and final outcome', () => {
  it.each([['error', '任务未完成'], ['cancelled', '任务已停止']] as const)(
    'distinguishes %s from a fully checked plan without rewriting any steps', (status, label) => {
      const message = plan(status);
      const receipt = message.toolCalls[0].resultJson;
      const html = renderToStaticMarkup(<ChatMessage message={message} />);
      expect(html).toContain('报告副本已保存');
      expect(html).toContain(label);
      expect(html).toContain('清单已勾选 3 步');
      expect(html).not.toContain('3 已完成');
      expect(html.match(/data-task-status="completed" title="已完成"/g)).toHaveLength(steps.length);
      for (const step of steps) expect(html).toContain(step.content);
      expect(message.toolCalls[0].resultJson).toBe(receipt);
    },
  );

  it.each(['completed', 'streaming'] as const)('does not label %s as interrupted', status => {
    const html = render(plan(status));
    expect(html).toContain('3 已完成');
    expect(html).not.toMatch(/任务未完成|任务已停止/);
  });

  it.each([['error', '未完成'], ['cancelled', '已停止'], ['streaming', '进行中']] as const)(
    'keeps the most recent partial counts for %s', (status, label) => {
      const message = plan(status);
      message.toolCalls.push({ ...plan(status, [
        steps[0], { ...steps[1], status: 'in_progress' }, { ...steps[2], status: 'pending' },
      ]).toolCalls[0], id: 'revision' });
      expect(render(message)).toContain(`1 ${label} · 1 待处理 · 1 已完成`);
    },
  );

  it('does not invent a task list from an absent or cleared receipt', () => {
    const message = plan('error');
    expect(render({ ...message, toolCalls: [] })).toBe('');
    message.toolCalls.push({ ...plan('error', []).toolCalls[0], id: 'clear' });
    expect(render(message)).toBe('');
  });
});
