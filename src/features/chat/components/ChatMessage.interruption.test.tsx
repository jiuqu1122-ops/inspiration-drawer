import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage as Message } from '../model/chatTypes';
import { ChatMessage } from './ChatMessage';
import { ChatToolCallList } from './ChatToolCallList';

const timeout = '等待模型服务响应超时。';
const errorReply = (content: string, fields: Partial<Message> = {}): Message => ({
  id: 'reply', conversationId: 'design', role: 'assistant', status: 'error',
  content, createdAt: 1, attachments: [], toolCalls: [], ...fields,
});
const receipt = (toolName: string, result: unknown): Message['toolCalls'][number] => ({
  id: toolName, toolName, messageId: 'reply', status: 'completed', createdAt: 1,
  argumentsJson: '{}', resultJson: JSON.stringify(result),
});
const render = (message: Message) => renderToStaticMarkup(<ChatMessage message={message} />);

describe('interrupted chat reply presentation', () => {
  it('preserves project progress and distinguishes a rejected last round from previous calls', () => {
    const message = errorReply('请求未完成：模型达到了单轮输出长度上限，回复不完整，本批工具没有执行。\n最后完成的步骤是“运行文件制作命令”。\n中断前的进度说明（未核实）\n已找到依赖。', {
      usage: { settledCredits: '405.14755', raw: { completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } } },
      toolCalls: [receipt('run_command', {}), { ...receipt('read', {}), status: 'error' }],
    });
    const html = render(message);
    expect(html).toContain('8,192 个输出 Token 全部用于推理');
    expect(html).toContain('此前已完成 1 次工具调用');
    expect(html).toContain('已结算 405.14755 积分');
    expect(html).toContain('已找到依赖');
    expect(html).not.toContain('本地工具未执行');
  });

  it('distinguishes a specific refusal from a silent response', () => {
    expect(render(errorReply('请求未完成：模型服务拒绝了本轮请求，本批工具没有执行。'))).toContain('模型服务拒绝了本轮请求');
  });
  it('explains a settled all-reasoning limit and does not infer reasoning from an empty answer', () => {
    const limit = '请求未完成：模型达到了单轮输出长度上限，回复不完整，本批工具没有执行。';
    const usage = { settledCredits: '47.24935', raw: { completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } } };
    const html = render(errorReply(limit, { usage }));
    expect(html).toContain('8,192 个输出 Token 全部用于推理');
    expect(html).toContain('已结算 47.24935 积分');
    expect(html).toContain('重新生成会发起新请求');
    expect(render(errorReply(limit))).not.toContain('全部用于推理');
    const empty = render(errorReply('请求未完成：模型结束了本轮生成，没有提交可显示的答复或工具调用。', {
      usage: { settledCredits: '3.5872', raw: { completion_tokens: 182 } },
    }));
    expect(empty).toContain('模型没有返回正文或工具调用');
    expect(empty).not.toContain('全部用于推理');
  });

  it('puts partial text and delivered artifacts before the diagnostic and keeps stage commentary only in the trace', () => {
    const message = errorReply('已整理出三种材质。\n\n' + timeout, {
      thinkingSteps: [{ id: 'progress', type: 'progress', status: 'completed', title: '进展', detail: '我来整理材质。' }],
      toolCalls: [
        receipt('generate_image', { media: [{ name: '材质样本', url: 'https://example.org/sample.png' }] }),
        receipt('create_file', { files: [{ name: '清单.txt', path: '清单.txt' }] }),
      ],
    });
    const retry = vi.fn();
    const html = renderToStaticMarkup(<ChatMessage message={message} onRetry={retry} retryDisabled />);
    const [results, detail] = html.split('<details class="chat-message__status">');
    expect(results).toContain('已整理出三种材质。');
    expect(results).toContain('alt="材质样本"');
    expect(results).toContain('清单.txt');
    expect(results).not.toContain('我来整理材质。');
    expect(results).not.toContain('chat-message__progress');
    const trace = renderToStaticMarkup(<ChatToolCallList message={message} />);
    expect(trace.match(/我来整理材质。/g)).toHaveLength(1);
    expect(results).not.toContain(timeout);
    expect(detail).toContain('<summary>未收到完整回复 · 查看详情</summary><p>' + timeout + '</p>');
    expect(html).not.toMatch(/chat-message__error|发送补充要求/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>)[\s\S])*重新生成<\/button>/);
    expect(retry).not.toHaveBeenCalled();
  });

  it.each([timeout, '请求未完成：TASK_TIMEOUT：后台任务执行超时'])('shows verified read excerpts before %s and its checkpoint', diagnostic => {
    const checkpoint = '最后完成的步骤是“读取附件”。';
    const source = errorReply(diagnostic + '\r\n' + checkpoint, {
      toolCalls: [receipt('read_chat_attachment', { attachmentId: 'a', fileName: '样本.txt', text: '抗拉强度为 42 MPa。' })],
    });
    const original = structuredClone(source);
    const [body, detail] = render(source).split('<details class="chat-message__status">');
    expect(body).toContain('抗拉强度为 42 MPa。');
    expect(body).toContain('已读取部分内容');
    expect(body).not.toContain(checkpoint);
    expect(detail).toContain(checkpoint);
    expect(source).toEqual(original);
  });

  it.each([
    '请求未完成：发送内容过大，请减少附件数量或稍后重试。',
    '模型服务未授权这次请求（HTTP 403）。',
    '渠道可能已接单，钱包服务未收到完整结果。本次模型请求未结算积分；此前已完成请求的费用见下方。原请求已保留。（UPSTREAM_RESULT_UNKNOWN）',
    '请先打开需要修改的工作区。',
    '请求未完成：模型需要你先登录，本批工具没有执行。',
  ])('leaves actionable feedback in the body: %s', content => {
    const html = render(errorReply(content));
    expect(html).toContain(content);
    expect(html).not.toContain('chat-message__status');
  });

  it('folds only the recorded submission disconnect and lookup miss, preserving the retry action', () => {
    const diagnostic = '请求未完成：提交后台任务失败：自动代理线路 peer closed connection without sending TLS close_notify；按原请求号查询时，后台尚无任务记录';
    const [body, details] = renderToStaticMarkup(<ChatMessage message={errorReply('中途进展。\n' + diagnostic)} onRetry={() => {}} />)
      .split('<details class="chat-message__status">');
    expect(body).toContain('中途进展。');
    expect(body).toContain('提交时连接中断，查询时后台尚无任务记录。');
    expect(body).not.toContain('peer closed');
    expect(details).toContain(diagnostic);
    expect(details).toContain('重新生成');
    expect(body + details).not.toMatch(/5 次|[1-5]\/5/);
    expect(render(errorReply(diagnostic.replace('peer closed connection', 'HTTP 403')))).not.toContain('连接诊断');
  });

  it('keeps a blocked step and its next action outside the technical details', () => {
    const action = '停在“保存文件”。请先选择一个可写目录。';
    const [body, detail] = render(errorReply(timeout + '\n' + action)).split('<details class="chat-message__status">');
    expect(body).toContain(action);
    expect(body).not.toContain(timeout);
    expect(detail).toContain(timeout);
    expect(detail).not.toContain(action);
  });

  it('provides a neutral empty state without claiming a result or offering an unavailable action', () => {
    const html = render(errorReply(''));
    expect(html).toContain('本轮没有返回最终答复。');
    expect(html).not.toMatch(/重新生成|发送补充要求|复制|查看详情/);
  });

  it.each(['completed', 'streaming', 'cancelled'] as const)('leaves %s text intact', status => {
    const html = render(errorReply(timeout, { status }));
    expect(html).toContain(timeout);
    expect(html).not.toContain('chat-message__status');
  });
});
