import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
import { invoke } from '@tauri-apps/api/core';
import { deleteRhinoConversationPreviews } from './rhinoStepPreviews';
import { deleteMediaReadConversationPreviews } from './mediaReadPreviews';
import {
  chatConversationInScope, deleteChatConversation, deleteChatConversations,
  listScopedChatConversations,
  migrateLegacyAgentConversations, readActiveChatConversationId, writeActiveChatConversationId, upsertChatConversation,
} from './chatStorage';
import { setChatAccountScope } from './chatAccountScope';
import { searchChatSessionHistory } from './chatSessionHistory';
import { addChatProject, readChatHistoryPreferences } from './chatWorkbenchHistoryPreferences';
import { getWorkflowChatBinding, saveWorkflowChatBinding } from './workflowChatStorage';
import { loadChatWorkflowDraft, saveChatWorkflowDraft } from '../attachments/chatWorkflowDraftStore';
import type { PendingChatAttachment } from '../model/chatTypes';
vi.mock('./rhinoStepPreviews', () => ({deleteRhinoConversationPreviews: vi.fn(async()=>{})}));
vi.mock('./mediaReadPreviews', () => ({deleteMediaReadConversationPreviews: vi.fn(async()=>{})}));
import type { ChatConversation } from '../model/chatTypes';

const conversation = (id: string, title: string): ChatConversation => ({
  id, title, model: 'model', createdAt: 1, updatedAt: 1, archived: false,
});

describe('chat storage per signed-in account', () => {
  afterEach(() => {
    setChatAccountScope(null);
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function setupStorage() {
    const items = new Map<string, string>();
    const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => items.set(k, v) };
    vi.stubGlobal('localStorage', storage);
    return storage;
  }

  it('restores active chats, projects, workflow results and drafts only to the same account', () => {
    const store = setupStorage();
    const full = { getItem: () => null, setItem: () => { throw Error('full'); } };
    const binding = { canvasId: 'canvas', nodeId: 'node', conversationId: 'private' };
    setChatAccountScope('first');
    for (const scope of ['desktop', 'canvas', 'rhino'] as const) writeActiveChatConversationId(scope, scope);
    addChatProject('Private', 'D:/private');
    saveChatWorkflowDraft('shared', [{ type: 'workflow', metadataJson: '{}' } as PendingChatAttachment]);
    for (const s of [store, full]) saveWorkflowChatBinding(binding, s);
    for (const account of [null, 'second']) {
      setChatAccountScope(account);
      for (const scope of ['desktop', 'canvas', 'rhino'] as const) expect(readActiveChatConversationId(scope)).toBe('');
      expect(readChatHistoryPreferences().projects).toEqual([]);
      expect(loadChatWorkflowDraft('shared')).toEqual([]);
      for (const s of [store, full]) expect(getWorkflowChatBinding('canvas', 'node', s)).toBeUndefined();
    }
    writeActiveChatConversationId('other');
    setChatAccountScope('first');
    for (const scope of ['desktop', 'canvas', 'rhino'] as const) expect(readActiveChatConversationId(scope)).toBe(scope);
    expect(readChatHistoryPreferences().projects).toEqual(['Private']);
    expect(loadChatWorkflowDraft('shared')).toHaveLength(1);
    for (const s of [store, full]) expect(getWorkflowChatBinding('canvas', 'node', s)).toMatchObject(binding);
  });

  it('waits for a verified login and imports unassigned history once for both chat hosts', async () => {
    const store = setupStorage();
    const legacy = { id: 'legacy', messages: [{ id: 'one', content: 'old message' }] };
    const raw = JSON.stringify([legacy, { id: 'blank', title: '新对话', messages: [] }]);
    store.setItem('drawer_agent_conversations_v1', raw);
    store.setItem('drawer_chat_active_conversation_v1', 'legacy');
    expect(await migrateLegacyAgentConversations()).toBe(0);
    expect(invoke).not.toHaveBeenCalled();
    expect(store.getItem('drawer_chat_sqlite_migration_v1')).toBeNull();
    setChatAccountScope('alice');
    store.setItem('drawer_chat_sqlite_migration_v1:account:alice', 'completed');
    vi.mocked(invoke).mockResolvedValueOnce(1);
    const drawer = migrateLegacyAgentConversations('model');
    const canvas = migrateLegacyAgentConversations('model');
    expect(await Promise.all([drawer, canvas])).toEqual([1, 1]);
    expect(invoke).toHaveBeenCalledWith('chat_migrate_legacy', {
      payload: { conversations: [legacy], defaultModel: 'model', deviceWide: true }, expectedAccountKey: 'alice',
    });
    expect(store.getItem('drawer_chat_sqlite_migration_v1')).toBe('completed');
    expect(store.getItem('drawer_agent_conversations_v1')).toBe(raw);
    for (const account of ['alice', 'bob', null]) {
      setChatAccountScope(account);
      expect(readActiveChatConversationId()).toBe('');
      expect(await migrateLegacyAgentConversations()).toBe(0);
    }
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps a completed device import closed and reads only the active account cache', async () => {
    const store = setupStorage();
    store.setItem('drawer_chat_sqlite_migration_v1', 'completed');
    store.setItem('drawer_agent_conversations_v1', '[{"id":"already-imported"}]');
    store.setItem('drawer_agent_conversations_v1:account:alice', '[{"id":"alice-only"}]');
    setChatAccountScope('bob');
    expect(await migrateLegacyAgentConversations()).toBe(0);
    expect(invoke).not.toHaveBeenCalled();
    setChatAccountScope('alice');
    vi.mocked(invoke).mockResolvedValueOnce(1);
    expect(await migrateLegacyAgentConversations()).toBe(1);
    expect(invoke).toHaveBeenCalledWith('chat_migrate_legacy', {
      payload: { conversations: [{ id: 'alice-only' }], defaultModel: '' }, expectedAccountKey: 'alice',
    });
    expect(store.getItem('drawer_chat_sqlite_migration_v1:account:alice')).toBe('completed');
  });

  it('retries failed imports and does not resubmit the same history during an account switch', async () => {
    const store = setupStorage();
    store.setItem('drawer_agent_conversations_v1', '[{"id":"legacy"}]');
    setChatAccountScope('alice');
    vi.mocked(invoke).mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce(1);
    await expect(migrateLegacyAgentConversations()).rejects.toThrow('busy');
    expect(store.getItem('drawer_chat_sqlite_migration_v1')).toBeNull();
    const alice = migrateLegacyAgentConversations();
    setChatAccountScope('bob');
    const bob = migrateLegacyAgentConversations();
    expect(await Promise.all([alice, bob])).toEqual([1, 0]);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith('chat_migrate_legacy', expect.objectContaining({ expectedAccountKey: 'alice' }));
  });

  it('does not mark device history completed when the upgrade owner has switched away', async () => {
    const store = setupStorage();
    store.setItem('drawer_agent_conversations_v1', '[{"id":"legacy"}]');
    vi.mocked(invoke).mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    setChatAccountScope('bob');
    expect(await migrateLegacyAgentConversations()).toBe(0);
    expect(store.getItem('drawer_chat_sqlite_migration_v1')).toBeNull();
    setChatAccountScope('alice');
    expect(await migrateLegacyAgentConversations()).toBe(1);
    expect(store.getItem('drawer_chat_sqlite_migration_v1')).toBe('completed');
    expect(invoke).toHaveBeenLastCalledWith('chat_migrate_legacy', expect.objectContaining({ expectedAccountKey: 'alice' }));
  });

  it('binds new writes to the verified login', async () => {
    setChatAccountScope('alice');
    const chat = conversation('new', 'new');
    await upsertChatConversation(chat);
    expect(invoke).toHaveBeenCalledWith('chat_upsert_conversation', { conversation: chat, expectedAccountKey: 'alice' });
  });

  it.each([199, 200, 201, 500])('includes the oldest of %i desktop records in full-text search', async count => {
    setChatAccountScope('alice');
    const records = Array.from({ length: count }, (_, index) => conversation(`chat-${index}`, '普通对话'));
    const oldest = records[count - 1].id;
    const offsets: number[] = [];
    vi.mocked(invoke).mockImplementation(async (command, raw) => {
      const args = raw as Record<string, unknown>;
      if (command === 'desktop_harness_capability') return { matched: args?.conversationId === oldest };
      expect(command).toBe('chat_list_conversations');
      expect(args).toMatchObject({ expectedAccountKey: 'alice', options: { scope: 'desktop', archived: false, limit: 200 } });
      const { offset, limit } = args?.options as { offset: number; limit: number };
      offsets.push(offset);
      return records.slice(offset, offset + limit);
    });
    const ids = (await listScopedChatConversations('desktop')).map(row => row.id);
    expect(ids).toEqual(records.map(row => row.id));
    expect(offsets).toEqual(Array.from({ length: Math.floor(count / 200) + 1 }, (_, index) => index * 200));
    expect(await searchChatSessionHistory('正文', ids, new AbortController().signal)).toEqual(new Set([oldest]));
    vi.mocked(invoke).mockReset();
  });

  it('rejects a repeated full page or a change of owner instead of returning an incomplete list', async () => {
    setChatAccountScope('alice');
    const page = Array.from({ length: 200 }, (_, index) => conversation(`chat-${index}`, '普通对话'));
    vi.mocked(invoke).mockResolvedValueOnce(page).mockResolvedValueOnce(page);
    await expect(listScopedChatConversations('desktop')).rejects.toThrow('继续加载');
    vi.mocked(invoke).mockResolvedValueOnce(page).mockImplementationOnce(async () => {
      setChatAccountScope('bob');
      return [];
    });
    await expect(listScopedChatConversations('desktop')).rejects.toThrow('账号已切换');
  });
});

describe('chat conversation scope isolation', () => {
  it('keeps Rhino conversations out of desktop history and vice versa', () => {
    const desktop = conversation('chat-conversation-desktop', 'Desktop discussion');
    const rhino = conversation('rhino-chat-conversation-rhino', 'Rhino 对话');
    expect(chatConversationInScope(desktop, 'desktop')).toBe(true);
    expect(chatConversationInScope(desktop, 'rhino')).toBe(false);
    expect(chatConversationInScope(rhino, 'desktop')).toBe(false);
    expect(chatConversationInScope(rhino, 'rhino')).toBe(true);
  });

  it('classifies legacy shared Rhino chats by their title to keep them out of desktop Chat', () => {
    const legacyRhino = conversation('chat-conversation-legacy', 'Rhino 对话');
    expect(chatConversationInScope(legacyRhino, 'desktop')).toBe(false);
    expect(chatConversationInScope(legacyRhino, 'rhino')).toBe(true);
  });

  it('keeps new canvas history independent and leaves older shared conversations in Chat', () => {
    const canvas = conversation('canvas-chat-conversation-work', 'Rhino 对话草稿');
    const earlier = conversation('chat-conversation-earlier', 'Old work');
    expect(chatConversationInScope(canvas, 'canvas')).toBe(true);
    expect(chatConversationInScope(canvas, 'desktop')).toBe(false);
    expect(chatConversationInScope(canvas, 'rhino')).toBe(false);
    expect(chatConversationInScope(earlier, 'canvas')).toBe(false);
    expect(chatConversationInScope(earlier, 'desktop')).toBe(true);
  });
});

it('purges only the thumbnails of successfully deleted chats, including batch deletion',async()=>{
  vi.mocked(invoke).mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('busy'));
  await expect(deleteChatConversations(['kept','removed','busy'])).resolves.toEqual(['removed']);
  expect(vi.mocked(deleteRhinoConversationPreviews).mock.calls).toEqual([['removed']]);
  expect(vi.mocked(deleteMediaReadConversationPreviews).mock.calls).toEqual([['removed']]);
  vi.mocked(invoke).mockResolvedValueOnce(true);vi.mocked(deleteRhinoConversationPreviews).mockRejectedValueOnce(new Error('unavailable'));
  await expect(deleteChatConversation('another')).resolves.toBe(true);
  expect(vi.mocked(deleteMediaReadConversationPreviews).mock.calls).toEqual([['removed'], ['another']]);
});
