import { invoke } from '@tauri-apps/api/core';
import type {
  ChatAttachment,
  ChatConversation,
  ChatMessage,
  ChatMessagePage,
  ChatSummary,
  ChatToolCall,
} from '../model/chatTypes';

import { deleteRhinoConversationPreviews } from './rhinoStepPreviews';
import { deleteMediaReadConversationPreviews } from './mediaReadPreviews';
import { publicModelFailure, isChatModelBusyError } from '../runtime/chatStream';

const LEGACY_CONVERSATIONS_KEY = 'drawer_agent_conversations_v1';
const LEGACY_MIGRATION_MARKER = 'drawer_chat_sqlite_migration_v1';
const ACTIVE_CHAT_KEY = 'drawer_chat_active_conversation_v1';

export const listChatConversations = (search = '', limit = 100, offset = 0) => (
  invoke<ChatConversation[]>('chat_list_conversations', {
    options: { search, archived: false, limit, offset },
  })
);

export const listArchivedChatConversations = (limit = 50, offset = 0) => (
  invoke<ChatConversation[]>('chat_list_conversations', {
    options: { archived: true, limit, offset },
  })
);

export const countChatConversations = () => invoke<number>('chat_conversation_count');

export const upsertChatConversation = (conversation: ChatConversation) => (
  invoke<ChatConversation>('chat_upsert_conversation', { conversation })
);

export const deleteChatConversation = async (id: string) => {
  const deleted = await invoke<boolean>('chat_delete_conversation', { id });
  if (deleted) await Promise.allSettled([deleteRhinoConversationPreviews(id), deleteMediaReadConversationPreviews(id)]);
  return deleted;
};

export const deleteChatConversations = async (ids: string[], onFailure?: (id: string, error: unknown) => void) => {
  const deleted: string[] = [];
  for (const id of [...new Set(ids)]) {
    try { if (await deleteChatConversation(id)) deleted.push(id); }
    catch (error) { onFailure?.(id, error); }
  }
  return deleted;
};

export const listChatMessages = (
  conversationId: string,
  options: { beforeCreatedAt?: number; beforeId?: string; limit?: number } = {},
) => invoke<ChatMessagePage>('chat_list_messages', {
  options: {
    conversationId,
    beforeCreatedAt: options.beforeCreatedAt,
    beforeId: options.beforeId,
    limit: options.limit || 50,
  },
}).then(page => ({
  ...page,
  messages: page.messages.map(message => {
    if (message.role !== 'assistant' || message.status !== 'error') return message;
    const content = /^请求未完成[：:]/.test(message.content) && isChatModelBusyError(message.content)
      ? publicModelFailure(message.content) : message.content;
    const thinkingSteps = message.thinkingSteps?.map(step => step.status === 'error' && isChatModelBusyError(step.detail)
      ? { ...step, detail: publicModelFailure(step.detail) } : step);
    return { ...message, content, thinkingSteps };
  }),
}));

export async function readChatHistory(conversationId: string, throughMessageId?: string) {
  let cursor: Parameters<typeof listChatMessages>[1] = { limit: 100 };
  const pages: ChatMessage[][] = [];
  for (;;) {
    const page = await listChatMessages(conversationId, cursor);
    const boundary = throughMessageId ? page.messages.findIndex(message => message.id === throughMessageId) : -1;
    if (boundary >= 0) {
      pages.push(page.messages.slice(boundary));
      break;
    }
    pages.push(page.messages);
    if (!page.hasMore || page.nextBeforeCreatedAt == null || !page.nextBeforeId || page.nextBeforeId === cursor.beforeId) break;
    cursor = { ...cursor, beforeCreatedAt: page.nextBeforeCreatedAt, beforeId: page.nextBeforeId };
  }
  return pages.reverse().flat();
}

export const upsertChatMessage = (message: ChatMessage, replaceAssistant = false) => {
  const { htmlDrafts: _ephemeralPreview, ...persisted } = message;
  return invoke<ChatMessage>('chat_upsert_message', { message: persisted, ...(replaceAssistant ? { replaceAssistant: true } : {}) });
};

export const upsertChatAttachment = (attachment: ChatAttachment) => (
  invoke<ChatAttachment>('chat_upsert_attachment', { attachment })
);

export const upsertChatToolCall = (call: ChatToolCall) => (
  invoke<ChatToolCall>('chat_upsert_tool_call', { call })
);

export const getChatSummary = (conversationId: string) => (
  invoke<ChatSummary | null>('chat_get_summary', { conversationId })
);

export const upsertChatSummary = (summary: ChatSummary) => (
  invoke<ChatSummary>('chat_upsert_summary', { summary })
);

export type ChatConversationScope = 'desktop' | 'canvas' | 'rhino';
const CANVAS_CONVERSATION_ID_PREFIX = 'canvas-chat-conversation-';
const RHINO_CONVERSATION_ID_PREFIX = 'rhino-chat-conversation-';
const LEGACY_RHINO_TITLE_PREFIX = 'Rhino \u5bf9\u8bdd';
export const chatConversationInScope = (conversation: ChatConversation, scope: ChatConversationScope = 'desktop') => {
  if (conversation.id.startsWith(CANVAS_CONVERSATION_ID_PREFIX)) return scope === 'canvas';
  const isRhino = conversation.id.startsWith(RHINO_CONVERSATION_ID_PREFIX)
    || conversation.title.startsWith(LEGACY_RHINO_TITLE_PREFIX);
  return scope === (isRhino ? 'rhino' : 'desktop');
};
const activeConversationKey = (scope: ChatConversationScope = 'desktop') => scope === 'desktop' ? ACTIVE_CHAT_KEY : `${ACTIVE_CHAT_KEY}:${scope}`;
export const readActiveChatConversationId = (scope: ChatConversationScope = 'desktop') => localStorage.getItem(activeConversationKey(scope)) || '';
export const writeActiveChatConversationId = (id: string, scope: ChatConversationScope = 'desktop') => localStorage.setItem(activeConversationKey(scope), id);

export const migrateLegacyAgentConversations = async (defaultModel = '') => {
  if (localStorage.getItem(LEGACY_MIGRATION_MARKER) === 'completed') return 0;
  if (await countChatConversations() > 0) {
    localStorage.setItem(LEGACY_MIGRATION_MARKER, 'completed');
    return 0;
  }
  const raw = localStorage.getItem(LEGACY_CONVERSATIONS_KEY);
  if (!raw) {
    localStorage.setItem(LEGACY_MIGRATION_MARKER, 'completed');
    return 0;
  }
  let conversations: unknown;
  try { conversations = JSON.parse(raw); } catch (_) { return 0; }
  if (!Array.isArray(conversations)) return 0;
  const migrated = await invoke<number>('chat_migrate_legacy', { payload: { conversations, defaultModel } });
  localStorage.setItem(LEGACY_MIGRATION_MARKER, 'completed');
  return migrated;
};
