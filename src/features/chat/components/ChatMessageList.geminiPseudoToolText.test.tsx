import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { ChatMessage } from '../model/chatTypes';
import { ChatMessageList } from './ChatMessageList';

const call = 'call:default_api:web_search{queries:[{query:"上海设计展 官网"}]}';
vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  invoke: vi.fn(() => { throw new Error('Unexpected native request while rendering chat history'); }),
}));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

const message = (id: string, role: ChatMessage['role'], content: string): ChatMessage => ({
  id, role, content, conversationId: 'design', status: 'completed', createdAt: 1000, attachments: [], toolCalls: [],
});
const retry = vi.fn();
const render = (...messages: ChatMessage[]) => renderToStaticMarkup(<ChatMessageList messages={messages}
  visible loading={false} loadingOlder={false} hasMore={false} onLoadOlder={() => {}} onRetry={retry} />);

const receipt = (toolName: string, result: unknown): ChatMessage['toolCalls'][number] => ({
  id: 't-' + toolName, messageId: 'a', toolName, createdAt: 1000,
  status: 'completed', argumentsJson: '{}', resultJson: JSON.stringify(result),
});

describe('historical assistant message display', () => {
  it('removes leaked records from saved reply and progress but keeps the original and retry action', () => {
    const assistant: ChatMessage = {
      ...message('a', 'assistant', call + '\n请确认展会年份。'),
      thinkingSteps: [{ id: 'p', type: 'progress', title: '任务进展', detail: '正在核对展期。\n' + call, status: 'completed' }],
    };
    const html = render(message('u', 'user', '查一下上海设计展的日期'), assistant);
    expect(html).not.toContain('default_api');
    expect(html).toContain('请确认展会年份。');
    expect(html).not.toContain('正在核对展期。');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('chat-message__progress');
    // A running receipt opens the real trace by default. The same saved stage
    // still passes through ChatMessage's display-copy sanitization when shown.
    const expanded = render(message('u', 'user', '查一下上海设计展的日期'), { ...assistant, status: 'streaming',
      toolCalls: [{ ...receipt('web_search', {}), status: 'running' }] });
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain('class="chat-trace__phase"');
    expect(expanded.match(/正在核对展期。/g)).toHaveLength(1);
    expect(expanded).not.toContain('default_api');
    expect(expanded).not.toContain('chat-message__progress');
    expect(html).toContain('重新生成');
    expect(assistant.content).toContain(call);
    expect(assistant.thinkingSteps?.[0].detail).toContain(call);
    expect(assistant.toolCalls).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it('keeps a quoted user message and its API example, then filters the next turn independently', () => {
    const html = render(message('u1', 'user', '这个 API 是什么？\n' + call),
      message('chat-user-steering-1', 'user', '继续'), message('a1', 'assistant', call),
      message('u2', 'user', '查一下展期'), message('a2', 'assistant', call.replace('上海设计展', '隐藏查询')));
    expect(html.match(/call:default_api:web_search/g)).toHaveLength(2);
    expect(html).not.toContain('隐藏查询');
  });

  it('shows a search step only when the saved message has a structured receipt', () => {
    const assistant = message('a', 'assistant', call);
    expect(render(assistant)).not.toContain('执行记录 ·');
    assistant.toolCalls = [{ id: 'search', messageId: assistant.id, toolName: 'web_search',
      status: 'completed', createdAt: 1000, argumentsJson: '{"query":"上海设计展"}' }];
    const html = render(assistant);
    expect(html).toContain('执行记录 · 1 步');
    expect(html).not.toContain('default_api');
  });

  it('shows a neutral explanation and enabled retry for a pseudo-only final with no evidence', () => {
    const assistant = message('a', 'assistant', '\u200B' + call + '\n \u200B');
    const html = render(assistant);
    expect(html).toContain('这条回复的正文只有工具调用文本。');
    const retryButton = [...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)]
      .find(([, , label]) => label.includes('重新生成'));
    expect(retryButton).toBeDefined();
    expect(retryButton![1]).not.toContain('disabled');
    expect(html).not.toMatch(/default_api|已搜|未搜|已调用联网搜索|本次未进行联网搜索/);
    expect(retry).not.toHaveBeenCalled();
    expect(render({ ...assistant, status: 'streaming' })).not.toContain('正文只有工具调用文本');
  });

  it('uses a saved attachment passage locally, without inferring a historical search status', () => {
    const fetch = vi.fn(() => { throw new Error('Unexpected network request while rendering history'); });
    vi.stubGlobal('fetch', fetch);
    const assistant = message('a', 'assistant', call);
    assistant.toolCalls = [
      receipt('read_chat_attachment', { attachmentId: 'a1', fileName: '调研报告.pdf', text: '样本共 46 份，其中有效回复 39 份。' }),
      { ...receipt('web_search', { error: '中断' }), status: 'error' },
    ];
    const html = render(assistant);
    expect(html).toContain('《调研报告.pdf》已读取部分内容');
    expect(html).toContain('样本共 46 份，其中有效回复 39 份。');
    expect(html).not.toMatch(/default_api|已调用联网搜索|本次未进行联网搜索|搜索取得了/);
    expect(assistant.content).toBe(call);
    expect(retry).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('quotes the saved page body and distinguishes it from a discovery-only search result', () => {
    const assistant = message('a', 'assistant', call);
    assistant.toolCalls = [receipt('web_search', { results: [
      { title: '展会公告', url: 'https://example.org/notice', readStatus: 'read', content: '报到时间为上午九点。' },
      { title: '展会线索', url: 'https://example.org/lead', readStatus: 'discovery_only', content: '这不是已读取的正文' },
    ] })];
    const html = render(assistant);
    expect(html).toContain('展会公告');
    expect(html).toContain('报到时间为上午九点。');
    expect(html).toContain('取得了 1 个网页的正文摘录');
    expect(html).not.toContain('这不是已读取的正文');
    expect(html).not.toContain('default_api');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('protects streaming content and reasoning excerpt before the next chunk arrives', () => {
    const assistant: ChatMessage = {
      ...message('a', 'assistant', '我先核对。\ncall:def'), status: 'streaming',
      reasoning: '核对中。\ncall:default_api:web_',
    };
    const html = render(assistant);
    expect(html).toContain('我先核对。');
    expect(html).not.toContain('call:def');
  });
});

describe('historical rejected tool batch after a verified read', () => {
  const unnamed = '请求未完成：模型请求了本轮未提供的工具，本批工具没有执行。';
  const named = unnamed.replace('工具，', '工具（web_search），');
  const savedText = '样品 A 的有效厚度为 12 毫米。';
  const read = receipt('read_chat_attachment', { attachmentId: 'doc', fileName: '检验报告.txt', text: savedText });
  const history = (reason: string, ...calls: ChatMessage['toolCalls']): ChatMessage => ({
    ...message('a', 'assistant', reason + '\n最后完成的步骤是“读取附件”。'), status: 'error', toolCalls: calls,
  });
  const failed = (name: string, error: string): ChatMessage['toolCalls'][number] => ({
    ...receipt(name, { error }), status: 'error',
  });

  it.each([
    history(named, read),
    history(unnamed, read, failed('web_search', unnamed)),
  ])('restores the excerpt, acknowledges a verified search rejection and leaves the original error intact', assistant => {
    const original = structuredClone(assistant);
    const fetch = vi.fn(() => { throw new Error('Unexpected network request'); });
    vi.stubGlobal('fetch', fetch);
    const html = render(assistant);
    expect(html).toContain(savedText);
    expect(html).toContain('《检验报告.txt》已读取部分内容');
    expect(html).toContain('尚未生成完整分析');
    expect(html).toContain('本次未进行联网搜索');
    expect(html).not.toContain('chat-message__error');
    expect(html).toContain('重新生成');
    expect(assistant).toEqual(original);
    expect(fetch).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it.each([history(unnamed, read), history(named, read, failed('web_search', '网络超时')),
    history(named, read, receipt('web_search', { results: [] }))])('keeps incomplete search history neutral', assistant => {
    const html = render(assistant);
    expect(html).toContain(savedText);
    expect(html).not.toMatch(/chat-message__error|未进行联网搜索|已调用联网搜索/);
  });

  it('keeps earlier verified search results when a later search batch was rejected', () => {
    const earlier = receipt('web_search', { results: [{ title: '说明', url: 'https://example.org/spec', content: '网页实测厚度一致。' }] });
    const html = render(history(named, read, earlier));
    expect(html).toContain(savedText);
    expect(html).toContain('网页实测厚度一致。');
    expect(html).toContain('取得了 1 个网页的正文摘录');
    expect(html).not.toMatch(/未进行联网搜索|chat-message__error/);
  });

  it.each([
    history(named.replace('web_search', 'create_file'), read),
    history(unnamed, read, failed('create_file', '保存失败')),
    history('请求未完成：模型服务过滤了这次回复，本批工具没有执行。', read),
    history(named, { ...read, status: 'cancelled' }),
    history(named, receipt('read_chat_attachment', { fileName: '检验报告.txt', text: '' })),
    history(named, receipt('web_search', { results: [{ title: '线索', url: 'https://example.org', snippet: '摘要' }] })),
  ])('leaves other failures and messages lacking a read passage visible', assistant => {
    const html = render(assistant);
    expect(html).toContain('<summary>本批工具未执行 · 查看详情</summary>');
    expect(html).toContain('本批工具没有执行');
    expect(html).not.toContain(savedText);
    expect(html).not.toContain('本次未进行联网搜索');
  });

  it('preserves user cancellation even when there is both a read receipt and the rejection text', () => {
    const html = render({ ...history(named, read), status: 'cancelled' });
    expect(html).toContain('已停止');
    expect(html).toContain('本批工具没有执行');
    expect(html).not.toContain(savedText);
    expect(html).not.toContain('本次未进行联网搜索');
  });
});
