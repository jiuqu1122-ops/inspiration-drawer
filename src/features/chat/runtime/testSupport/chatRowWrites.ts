import type { ChatAttachment, ChatMessage, ChatToolCall } from '../../model/chatTypes';

type Indexes = { attachments?: Map<string, ChatAttachment>; tools?: Map<string, ChatToolCall> };

function upsertChild<T extends ChatAttachment | ChatToolCall>(rows: T[], row: T): T[] {
  const next = [...rows];
  const index = next.findIndex(item => item.id === row.id);
  if (index === -1) next.push(row);
  else next[index] = { ...row, createdAt: next[index].createdAt };
  return next.sort((a, b) => a.createdAt - b.createdAt);
}

// Fixture maps expose the joined rows returned by chat_list_messages. As in
// chat_repository.rs, writing the message itself never writes its child rows.
export function writeChatRow(messages: Map<string, ChatMessage>, command: string,
  args: Record<string, unknown>, indexes: Indexes = {}) {
  if (command === 'chat_upsert_message') {
    const row = structuredClone(args.message as ChatMessage);
    const old = messages.get(row.id);
    if (old && old.conversationId !== row.conversationId) throw new Error('Wrong conversation');
    if (args.replaceAssistant) {
      if (old?.role !== 'assistant' || old.status === 'streaming' || row.role !== 'assistant' || row.status !== 'streaming') {
        throw new Error('Cannot replace this assistant message');
      }
      for (const item of old.attachments) indexes.attachments?.delete(item.id);
      for (const item of old.toolCalls) indexes.tools?.delete(item.id);
    }
    const keep = args.replaceAssistant ? undefined : old;
    messages.set(row.id, { ...row, role: old?.role ?? row.role, createdAt: old?.createdAt ?? row.createdAt,
      attachments: keep?.attachments ?? [], toolCalls: keep?.toolCalls ?? [] });
    return row;
  }
  if (command === 'chat_upsert_attachment') {
    const row = structuredClone(args.attachment as ChatAttachment);
    const message = messages.get(row.messageId);
    if (!message) throw new Error('Missing attachment parent');
    indexes.attachments?.set(row.id, row);
    messages.set(message.id, { ...message, attachments: upsertChild(message.attachments, row) });
    return row;
  }
  if (command === 'chat_upsert_tool_call') {
    const row = structuredClone(args.call as ChatToolCall);
    const message = messages.get(row.messageId);
    if (!message) throw new Error('Missing tool call parent');
    indexes.tools?.set(row.id, row);
    messages.set(message.id, { ...message, toolCalls: upsertChild(message.toolCalls, row) });
    return row;
  }
}
