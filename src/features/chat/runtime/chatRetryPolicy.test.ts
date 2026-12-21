import { describe, expect, it } from 'vitest';
import type { ChatMessage, ChatToolCall } from '../model/chatTypes';
import { getChatRetryContext } from './chatRetryPolicy';

const media = [{ id: 'cat', type: 'image', path: 'cat.png' }];
function call(toolName: string, receipt: unknown, args = {}): ChatToolCall {
  return { id: toolName, toolName, messageId: 'reply', argumentsJson: JSON.stringify(args),
    resultJson: JSON.stringify(receipt), status: 'completed', createdAt: 2 };
}
function retry(toolCalls: ChatToolCall[], imageId: string | undefined, status: ChatMessage['status'] = 'completed') {
  const user: ChatMessage = { conversationId: 'canvas', role: 'user', id: 'user', content: '画一只猫', status: 'completed',
    attachments: [], toolCalls: [], createdAt: 1 };
  const reply: ChatMessage = { ...user, id: 'reply', role: 'assistant', status, toolCalls, createdAt: 2 };
  return getChatRetryContext([user, reply], reply, true, false, imageId);
}

describe('interrupted desktop chat', () => {
  it('only offers a new Rhino draft for a local failed launch with no dispatched tools', () => {
    const user: ChatMessage = { id: 'brief', conversationId: 'chat', role: 'user', content: '用 Rhino 9 建模一个盒子',
      createdAt: 1, status: 'completed', attachments: [], toolCalls: [] };
    const failed: ChatMessage = { ...user, id: 'reply', role: 'assistant', status: 'error', createdAt: 2,
      content: '请求未完成：RHINO_OUTCOME_UNKNOWN: Rhino 已返回启动回执，但未能确认新实例和空白文档的身份。本轮未派发建模，当前对话不会重复启动。',
      thinkingSteps: [{ id: 'reply:thinking:rhino-connection', type: 'context', status: 'error', title: '正在连接 Rhino 文档' }] };
    const context = (message = failed, brief = user, desktop = true) => getChatRetryContext([brief, message], message, desktop);
    expect(context()).toMatchObject({ action: { kind: 'regenerate', confirmation: 'rhino-new-draft' }, replaceFailedReply: false });
    for (const other of [
      context({ ...failed, thinkingSteps: [] }),
      context({ ...failed, dshTurnId: 'dispatched' }),
      context({ ...failed, content: '请求未完成：RHINO_NATIVE_OUTCOME_UNCONFIRMED: Rhino 保存文件大小无效' }),
      context({ ...failed, content: '请求未完成：RHINO_OUTCOME_UNKNOWN: Rhino 启动超时或提前退出。' }),
      context(failed, { ...user, content: '在当前 Rhino 文档建模一个盒子' }),
      context(failed, { ...user, content: '继续' }),
      context(failed, user, false),
    ]) expect(other).toMatchObject({ action: { kind: 'regenerate' }, replaceFailedReply: true });
    const write = { ...call('rhino_native_run_python', { error: 'RHINO_NATIVE_OUTCOME_UNCONFIRMED' }), status: 'error' as const };
    expect(context({ ...failed, toolCalls: [write] })?.action).toEqual({ kind: 'regenerate' });
  });

  it('distinguishes an already billed operation from a failed model request', () => {
    const calls = [{ ...call('create_layered_psd', { chargedCredits: 40 }), status: 'error' as const }];
    expect(retry(calls, undefined, 'error')).toMatchObject({
      action: { kind: 'regenerate', confirmation: 'tool-effects' }, replaceFailedReply: false,
    });
  });

  it.each(['error', 'cancelled'] as const)('allows a fresh turn after %s while retaining previous tool receipts', status => {
    const calls = [call('write', { path: 'scene.blend' }), { ...call('render', {}), status }];
    expect(retry(calls, undefined, status)).toMatchObject({
      action: { kind: 'regenerate' }, replaceFailedReply: false,
    });
    expect(retry(calls, undefined, status)?.action).not.toHaveProperty('confirmation');
  });
});

describe('canvas image card redraw', () => {
  it('requires the selected card and keeps the ordinary retry for mixed effects', () => {
    const images = [call('search_tools', {}), call('edit_image', { media })];
    expect(retry(images, 'cat')?.action).toEqual({ kind: 'canvas-image' });
    for (const id of [undefined, 'another-image']) {
      expect(retry(images, id)?.action).toEqual({ kind: 'regenerate', confirmation: 'tool-effects' });
    }
    for (const other of ['create_file', 'generate_video', 'run_workflow', 'add_to_canvas', 'local_project']) {
      expect(retry([...images, call(other, {})], 'cat')?.action).toEqual({ kind: 'regenerate', confirmation: 'tool-effects' });
    }
  });

  it.each(['batch_image_operation', 'generate_image_variants'])('requires complete child receipts for %s', name => {
    const receipt = { total: 1, succeeded: 1, failed: 0, results: [{ status: 'completed', media }] };
    expect(retry([call(name, receipt)], 'cat')?.action).toEqual({ kind: 'canvas-image' });
    for (const incomplete of [call(name, { ...receipt, total: 2 }), call(name, { ...receipt, failed: 1 }),
      call(name, { ...receipt, results: [{ status: 'error', media }] })]) {
      expect(retry([incomplete], 'cat')?.action).toMatchObject({ confirmation: 'upstream' });
    }
  });

  it('keeps the charge warning and the original material if any image job is unsettled', () => {
    const successful = call('generate_image', { media });
    const unknown = { ...call('edit_image', { error: '原任务结果待确认。请求 ID：example' }), status: 'error' as const };
    for (const calls of [[successful, unknown], [call('generate_image', { media, partial: true })],
      [call('generate_image', { media }, { count: 2 })], [successful, call('edit_image', {})]]) {
      expect(retry(calls, 'cat')).toMatchObject({ action: { kind: 'canvas-image', confirmation: 'upstream' }, replaceFailedReply: false });
    }
    expect(retry([successful], 'cat', 'error')).toMatchObject({ action: { confirmation: 'upstream' }, replaceFailedReply: false });
  });
});
