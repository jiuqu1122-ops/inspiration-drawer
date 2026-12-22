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

// The conversation order is also used for model history. Only the view nests
// adjacent supplements into their owning assistant's execution timeline.
export function chatDisplayRows(messages: readonly ChatMessage[]) {
  const rows: { message: ChatMessage; supplements?: ChatMessage[] }[] = [];
  for (const message of messages) {
    let start = rows.length;
    if (message.role === 'assistant') {
      while (start > 0) {
        const prior = rows[start - 1].message;
        if (!isChatSupplement(prior) || prior.conversationId !== message.conversationId) break;
        start--;
      }
    }
    const supplements = start < rows.length ? rows.splice(start).map(row => row.message) : undefined;
    rows.push({ message, supplements });
  }
  return rows;
}
