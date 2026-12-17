import type { ChatMessage } from './chatTypes';

export const isChatSupplement = (message: ChatMessage) =>
  message.role === 'user' && message.id.startsWith('chat-user-steering-');

// The assistant row is created when a turn starts. Its supplements arrive
// later but precede its answer. Keep storage, pagination and retry order intact.
export function chatTurnOrder(messages: readonly ChatMessage[]) {
  const ordered = [...messages];
  for (let index = 1; index < ordered.length; index++) {
    const message = ordered[index];
    const reply = ordered[index - 1];
    if (!isChatSupplement(message) || reply.role !== 'assistant' || reply.conversationId !== message.conversationId) continue;
    ordered[index - 1] = message;
    ordered[index] = reply;
  }
  return ordered;
}
