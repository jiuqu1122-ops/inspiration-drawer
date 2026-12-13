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
