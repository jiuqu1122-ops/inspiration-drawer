import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../model/chatTypes';
import { createStreamingAssistantState, finalizeChatMessageState, upsertChatThinkingStep } from '../runtime/chatThinkingRuntime';
import { ChatThinkingDetails, ChatThinkingPanel, DrawerChatStatusPhrases } from './ChatThinkingPanel';

const message = (): ChatMessage => createStreamingAssistantState({
  id: 'assistant-1',
  conversationId: 'conversation-1',
  role: 'assistant',
  content: '',
  status: 'streaming',
  createdAt: 1_000,
  attachments: [],
  toolCalls: [],
}, 1_000);

describe('ChatThinkingPanel', () => {
  it('shows live status with details collapsed even while streaming', () => {
    const html = renderToStaticMarkup(<ChatThinkingPanel message={message()} />);
    expect(html).toContain('正在思考');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('正在分析问题');
  });

  it('announces the live attempt in the collapsed trace even with custom wait phrases, and retires it on completion', () => {
    const active = { ...message(), dshTurnId: 'dsh-turn-fixture' };
    const label = '正在重新连接 · 2/5';
    const render = (current: ChatMessage) => renderToStaticMarkup(
      <DrawerChatStatusPhrases.Provider value={['自定义等待提示']}>
        <ChatThinkingPanel message={current} reconnectLabel={label} />
      </DrawerChatStatusPhrases.Provider>,
    );
    const live = render(active);
    expect(live).toContain('role="status" aria-live="polite" aria-atomic="true">' + label);
    expect(live).toContain('class="chat-trace__title" title="' + label + '">' + label);
    expect(live).not.toContain('自定义等待提示');
    expect(render(finalizeChatMessageState(active, 'completed'))).not.toContain(label);
  });

  it('keeps elapsed time visible while the image tool is running and when it finishes', () => {
    const current = message();
    current.toolCalls.push({ id: 'image', messageId: current.id, toolName: 'generate_image', argumentsJson: '{}', status: 'running', createdAt: 1500 });
    expect(renderToStaticMarkup(<ChatThinkingPanel message={current} />)).toContain('chat-trace__time');
    const finished = finalizeChatMessageState(current, 'completed', 18_000);
    expect(renderToStaticMarkup(<ChatThinkingPanel message={finished} />)).toContain('17 秒');
  });

  it('shows upstream reasoning separately from real tool steps', () => {
    const withReasoning = upsertChatThinkingStep({
      ...message(),
      reasoning: '先阅读资料。\n这是上游公开摘要\n\n',
      reasoningStatus: 'streaming',
    }, 'tool-0', {
      type: 'search',
      title: '正在搜索素材库',
      status: 'running',
    }, 2_000);
    const collapsed = renderToStaticMarkup(<ChatThinkingPanel message={withReasoning} />);
    expect(collapsed).toContain('chat-trace__excerpt');
    expect(collapsed).toContain('这是上游公开摘要');
    expect(collapsed).not.toContain('先阅读资料。');
    expect(collapsed).not.toContain('正在搜索素材库');
    const html = renderToStaticMarkup(<ChatThinkingDetails message={withReasoning} />);
    expect(html).toContain('上游公开推理摘要');
    expect(html).toContain('这是上游公开摘要');
    expect(html).toContain('正在搜索素材库');
  });

  it('lists command attempts without marking nonzero exit codes', () => {
    const html = renderToStaticMarkup(<ChatThinkingDetails message={{ ...message(), toolCalls: [{
      id: 'command-1', messageId: 'assistant-1', toolName: 'local_project', status: 'completed', createdAt: 2_000,
      argumentsJson: JSON.stringify({ operation: 'run', command: 'Get-Location' }),
      resultJson: JSON.stringify({ exitCode: 1 }),
    }] }} />);
    expect(html).toContain('运行命令');
    expect(html).not.toContain('退出码 1');
    expect(html).toContain('chat-trace__item');
  });

  it.each([
    ['cancelled', '已停止'],
    ['error', '执行记录'],
  ] as const)('shows the %s terminal state', (status, label) => {
    const html = renderToStaticMarkup(
      <ChatThinkingPanel message={finalizeChatMessageState(message(), status, 4_000)} />,
    );
    expect(html).toContain(label);
    expect(html).toContain('aria-expanded="false"');
  });

  it('counts tool attempts without reporting an error or success in the trace', () => {
    const reply = finalizeChatMessageState(message(), 'completed', 4_000);
    const html = renderToStaticMarkup(<ChatThinkingPanel message={{ ...reply, content: '未能读取网页。', toolCalls: [{
      id: 'failed', messageId: reply.id, toolName: 'desktop_control', argumentsJson: '{}', status: 'error', createdAt: 1_500,
    }] }} />);
    expect(html).toContain('执行记录 · 1 步');
    expect(html).not.toContain('项失败');
    expect(html).not.toContain('已完成');
  });

  it('does not create an empty panel for an old completed message', () => {
    const oldMessage: ChatMessage = {
      ...message(),
      status: 'completed',
      thinkingSteps: undefined,
      reasoning: undefined,
      reasoningStatus: undefined,
    };
    expect(renderToStaticMarkup(<ChatThinkingPanel message={oldMessage} />)).toBe('');
  });
});
