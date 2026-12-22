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
  it('keeps public updates on screen between tools and collapses after the final reply', () => {
    const current = upsertChatThinkingStep(message(), 'progress-1', {
      type: 'progress', title: '任务进展', detail: '正在核对窄屏布局。', status: 'completed',
    }, 1_400);
    current.toolCalls.push({ id: 'review', messageId: current.id, toolName: 'view_image',
      argumentsJson: '{"input":"small.png"}', status: 'completed', createdAt: 1_500 });
    const render = (m: ChatMessage) => renderToStaticMarkup(<ChatThinkingPanel message={m} />);
    expect(render(current)).toContain('正在核对窄屏布局。');
    expect(render(finalizeChatMessageState(current, 'completed', 5_000))).not.toContain('正在核对窄屏布局。');
  });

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
    expect(collapsed).not.toContain('chat-trace__excerpt');
    expect(collapsed).not.toContain('这是上游公开摘要');
    expect(collapsed).not.toContain('先阅读资料。');
    expect(collapsed).toContain('正在搜索素材库');
    const html = renderToStaticMarkup(<ChatThinkingDetails message={withReasoning} />);
    expect(html).toContain('上游公开推理摘要');
    expect(html).toContain('这是上游公开摘要');
    expect(html).toContain('正在搜索素材库');
  });

  it('uses the current public task instead of concatenated model headings, even before visible calls arrive', () => {
    const headings = '**Inspecting model geometry****Reviewing hero render**';
    const current = upsertChatThinkingStep({ ...message(), dshTurnId: 'turn', reasoning: headings },
      'model-summary-1', { type: 'reasoning', status: 'running', title: '摘要', detail: headings }, 1_200);
    const plan = { id: 'plan', messageId: current.id, toolName: 'todo_write', argumentsJson: '{}',
      status: 'completed' as const, createdAt: 1_300,
      resultJson: JSON.stringify({ todos: [{ content: '**核对模型轮廓**', status: 'in_progress' }] }) };
    current.toolCalls.push(plan);
    const render = () => renderToStaticMarkup(
      <DrawerChatStatusPhrases.Provider value={['自定义等待提示']}><ChatThinkingPanel message={current} /></DrawerChatStatusPhrases.Provider>,
    );
    expect(render()).toContain('当前任务 · 核对模型轮廓');
    expect(render()).not.toMatch(/Inspecting|Reviewing|\*\*|自定义等待提示/);
    current.reasoning = undefined;
    current.toolCalls.push({ ...plan, id: 'end', resultJson: '{"todos":[]}' });
    expect(render()).not.toMatch(/Inspecting|Reviewing|核对模型轮廓/);
    expect(render()).toContain('自定义等待提示');
  });

  it('separates adjacent Markdown headings only inside the optional public summary', () => {
    const current = { ...message(), reasoning: '**Inspecting model geometry****Reviewing hero render**' };
    expect(renderToStaticMarkup(<ChatThinkingPanel message={current} />)).not.toContain('Inspecting');
    const details = renderToStaticMarkup(<ChatThinkingDetails message={current} />);
    expect(details).toContain('<strong>Inspecting model geometry</strong>');
    expect(details).toContain('<strong>Reviewing hero render</strong>');
    expect(details).not.toContain('****');
  });

  it.each([
    ['blender_review_render', '正在查看 Blender 渲染图', '正在分析 Blender 渲染图'],
    ['rhino_native_get_viewport_image', '正在查看 Rhino 视口', '正在分析 Rhino 视口图'],
    ['read_image', '正在查看图片', '正在分析图片'],
    ['view_image', '正在查看图片', '正在分析图片'],
  ])('shows %s activity before and after the tool runs, and retires it on completion', (toolName, running, reviewing) => {
    const current = message();
    current.toolCalls.push({ id: 'tool', messageId: current.id, toolName, argumentsJson: '{}', status: 'running', createdAt: 1_300 });
    const render = (m: ChatMessage) => renderToStaticMarkup(<ChatThinkingPanel message={m} />);
    expect(render(current)).toContain(`title="${running}"`);
    current.toolCalls[0].status = 'completed';
    expect(render(current)).toContain(`title="${reviewing}"`);
    expect(render({ ...current, content: '本次结果' })).toContain('正在生成回答');
    expect(render(finalizeChatMessageState(current, 'completed', 2_000))).not.toContain(reviewing);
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
