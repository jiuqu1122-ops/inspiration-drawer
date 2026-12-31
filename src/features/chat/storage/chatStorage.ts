import { invoke } from '@tauri-apps/api/core';
import { chatAccountStorageKey, getChatAccountScope } from './chatAccountScope';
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

const CONVERSATION_PAGE_SIZE = 200;

async function readConversations(options: {
  scope?: ChatConversationScope; archived?: boolean; search?: string; limit?: number; offset?: number; conversationId?: string;
}) {
  const expectedAccountKey = getChatAccountScope();
  const rows = await invoke<ChatConversation[]>('chat_list_conversations', { options, expectedAccountKey });
  if (getChatAccountScope() !== expectedAccountKey) throw new Error('账号已切换，请重新加载对话列表。');
  if (!Array.isArray(rows)) throw new Error('读取会话列表失败，请稍后重试。');
  return rows;
}

export async function listScopedChatConversations(scope: ChatConversationScope, search = '') {
  const owner = getChatAccountScope();
  const seen = new Set<string>();
  const conversations: ChatConversation[] = [];
  for (let offset = 0; ; offset += CONVERSATION_PAGE_SIZE) {
    const rows = await readConversations({ scope, search, archived: false, limit: CONVERSATION_PAGE_SIZE, offset });
    if (getChatAccountScope() !== owner) throw new Error('账号已切换，请重新加载对话列表。');
    const before = seen.size;
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      if (!row.archived && chatConversationInScope(row, scope)) conversations.push(row);
    }
    if (rows.length < CONVERSATION_PAGE_SIZE) return conversations;
    if (seen.size === before) throw new Error('会话列表未能继续加载，请重新打开。');
  }
}

// Only an empty, successful ID lookup confirms that a saved binding is gone.
export async function getChatConversation(conversationId: string, scope: ChatConversationScope) {
  if (!conversationId || !getChatAccountScope()) throw new Error('请先确认当前账号和会话。');
  const rows = await readConversations({ conversationId });
  if (rows.length === 0) return undefined;
  const row = rows[0];
  if (rows.length !== 1 || row.id !== conversationId || !chatConversationInScope(row, scope)) {
    throw new Error('无法核对原会话，请重新打开。');
  }
  if (row.archived) throw new Error('原会话已归档，请先恢复该会话。');
  return row;
}

export const listArchivedChatConversations = (limit = 50, offset = 0) => (
  readConversations({ scope: 'desktop', archived: true, limit, offset })
);

export const countChatConversations = () => invoke<number>('chat_conversation_count');

export const upsertChatConversation = (conversation: ChatConversation) => (
  invoke<ChatConversation>('chat_upsert_conversation', { conversation, expectedAccountKey: getChatAccountScope() })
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

export const upsertChatMessage = async (message: ChatMessage, replaceAssistant = false) => {
  const { htmlDrafts: _ephemeralPreview, ...persisted } = message;
  // These rows have their own native writers. Sending every historical tool result
  // through IPC and back on every progress tick multiplies peak renderer memory.
  const saved = await invoke<ChatMessage>('chat_upsert_message', {
    message: { ...persisted, attachments: [], toolCalls: [] }, ...(replaceAssistant ? { replaceAssistant: true } : {}),
  });
  return { ...saved, attachments: message.attachments, toolCalls: message.toolCalls };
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
const activeConversationKey = (scope: ChatConversationScope = 'desktop') =>
  chatAccountStorageKey(scope === 'desktop' ? ACTIVE_CHAT_KEY : `${ACTIVE_CHAT_KEY}:${scope}`);
export const readActiveChatConversationId = (scope: ChatConversationScope = 'desktop') => localStorage.getItem(activeConversationKey(scope)) || '';
export const writeActiveChatConversationId = (id: string, scope: ChatConversationScope = 'desktop') => localStorage.setItem(activeConversationKey(scope), id);

async function importLegacyChatHistory(expectedAccountKey: string, defaultModel: string) {
  let migrated = 0;
  for (const deviceWide of [false, true]) {
    if (getChatAccountScope() !== expectedAccountKey) break;
    const marker = deviceWide ? LEGACY_MIGRATION_MARKER : chatAccountStorageKey(LEGACY_MIGRATION_MARKER);
    if (localStorage.getItem(marker) === 'completed') continue;
    const raw = localStorage.getItem(deviceWide ? LEGACY_CONVERSATIONS_KEY : chatAccountStorageKey(LEGACY_CONVERSATIONS_KEY));
    if (!raw) continue;
    let records: unknown;
    try { records = JSON.parse(raw); } catch { continue; }
    if (!Array.isArray(records)) continue;
    // The legacy canvas bridge creates this placeholder even on a fresh install.
    const conversations = records.filter(record => typeof record?.id === 'string' && record.id.trim()
      && !(record.title === '新对话' && Array.isArray(record.messages) && !record.messages.length));
    if (conversations.length) {
      const inserted = await invoke<number>('chat_migrate_legacy', {
        payload: { conversations, defaultModel, ...(deviceWide ? { deviceWide } : {}) }, expectedAccountKey,
      });
      // A different account can receive zero while the upgrade owner still needs to import.
      if (deviceWide && inserted === 0) continue;
      migrated += inserted;
    }
    localStorage.setItem(marker, 'completed');
  }
  return migrated;
}

// Drawer and canvas both mount during sign-in. Wait for the same import before listing chats.
let legacyImport: { owner: string; promise: Promise<number> } | undefined;
export const migrateLegacyAgentConversations = async (defaultModel = ''): Promise<number> => {
  const owner = getChatAccountScope();
  if (!owner) return 0;
  if (legacyImport) {
    if (legacyImport.owner === owner) return legacyImport.promise;
    await legacyImport.promise.catch(() => {});
    if (getChatAccountScope() !== owner) return 0;
    return migrateLegacyAgentConversations(defaultModel);
  }
  const promise = importLegacyChatHistory(owner, defaultModel);
  legacyImport = { owner, promise };
  try { return await promise; }
  finally { legacyImport = undefined; }
};
