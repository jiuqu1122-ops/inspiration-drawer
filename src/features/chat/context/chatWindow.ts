import { composeRuntimeContext, estimateRuntimeContextTokens, RuntimeContextError } from './runtimeContextEngine';
import type { ChatSummary } from '../model/chatTypes';

// The provider accepts 200 messages. Reserve room for native instructions,
// observations and tool exchanges by reducing optional replay only.
export const preferredChatRows = 160;

export function chatWindowReserve(maxTokens: number, output: number, tools = 0) {
  const hard = output + tools;
  const flexibleReserve = Math.min(8_000, Math.floor(Math.max(0, maxTokens - hard) / 3));
  return { reservedTokens: hard + flexibleReserve, flexibleReserve };
}

export type ReduceChatHistory = (window: { tokens: number; rows: number }, signal?: AbortSignal) =>
  Promise<{ archivedIds: Set<string>; summary: ChatSummary } | undefined>;

/** Only the desktop history owner may replace visible rows. Reprice against
 * the actual prompt (including attachments, tools, skills and task state)
 * before submitting anything. Preserve every other object and its provenance. */
export async function composeChatWindow(input: Parameters<typeof composeRuntimeContext>[0], reduce?: ReduceChatHistory,
  signal?: AbortSignal) {
  let entries = input.entries;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await composeRuntimeContext({ ...input, entries });
    } catch (error) {
      if (!reduce || !(error instanceof RuntimeContextError) || !error.overflow) throw error;
      const dialogue = entries.filter(entry => entry.layer === 'conversation' && entry.required
        && entry.source.kind === 'conversation-log' && entry.source.trust === 'data');
      if (!dialogue.some(entry => entry.source.id !== 'chat-summary')) throw error;
      const tokens = dialogue.reduce((sum, entry) => sum + estimateRuntimeContextTokens(entry.messages), 0) - error.overflow.tokens;
      const rows = dialogue.length - error.overflow.messages;
      if (tokens <= 0 || rows < 1) throw error;
      const result = await reduce({ tokens, rows }, signal);
      signal?.throwIfAborted();
      if (!result) throw error;
      const { archivedIds, summary } = result;
      // At least one additional real message must have become durable. This
      // prevents a no-op, failed, or stale checkpoint from triggering new spend.
      const first = dialogue.find(entry => entry.source.id !== 'chat-summary' && archivedIds.has(entry.source.id));
      if (!first) throw error;
      entries = entries.flatMap(entry => {
        if (entry === first) return [{ ...first, source: { ...first.source, id: 'chat-summary', revision: String(summary.updatedAt) },
          messages: [{ role: 'assistant', content: `此前对话摘要：\n${summary.summary}` }] }];
        const history = entry.layer === 'conversation' && entry.source.kind === 'conversation-log' && entry.source.trust === 'data';
        return history && (entry.source.id === 'chat-summary' || archivedIds.has(entry.source.id)) ? [] : [entry];
      });
    }
  }
}
