import { expect, it, vi } from 'vitest';
const invoke = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
import { upsertChatMessage } from './chatStorage';
import type { ChatMessage } from '../model/chatTypes';
it('never persists or transmits ephemeral streamed tool-argument previews', async () => {
  const message: ChatMessage = { id: 'm', conversationId: 'c', role: 'assistant', content: '生成页面', status: 'streaming', createdAt: 1, attachments: [], toolCalls: [], htmlDrafts: [{ id: 'draft', name: 'p.html', source: '<html>ephemeral</html>' }] };
  await upsertChatMessage(message);
  expect(invoke.mock.calls[0]).toEqual(['chat_upsert_message', { message: { id: 'm', conversationId: 'c', role: 'assistant', content: '生成页面', status: 'streaming', createdAt: 1, attachments: [], toolCalls: [] } }]);
  expect(message.htmlDrafts).toHaveLength(1);
});

it('keeps separately persisted tool and attachment rows out of repeated progress writes', async () => {
  const message: ChatMessage = { id: 'reply', conversationId: 'c', role: 'assistant', content: '', status: 'streaming', createdAt: 1,
    attachments: [{ id: 'pic', messageId: 'reply', type: 'image', path: 'test.png', createdAt: 1 }],
    toolCalls: [{ id: 't', messageId: 'reply', toolName: 'read', argumentsJson: '{}', createdAt: 1,
      resultJson: 'x'.repeat(1_000_000), status: 'completed' }] };
  const returned = await upsertChatMessage(message);
  expect(invoke).toHaveBeenLastCalledWith('chat_upsert_message', { message: { ...message, toolCalls: [], attachments: [] } });
  expect(returned.toolCalls).toBe(message.toolCalls);
  expect(returned.attachments).toBe(message.attachments);
});
