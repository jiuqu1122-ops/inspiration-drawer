import { invoke } from '@tauri-apps/api/core';
import { beforeEach, expect, it, vi } from 'vitest';
import { importChatAgentKnowledgeAttachment, importChatAgentKnowledgeFile, normalizeChatAgentKnowledgeFiles, searchChatAgentKnowledge } from './chatAgentKnowledge';
import nativeReceipt from './testSupport/nativeKnowledgeReceipt.json';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const native = vi.mocked(invoke);
beforeEach(() => native.mockReset());

it('accepts the native receipt for both import entry points and preserves the ID for retrieval', async () => {
  native.mockResolvedValueOnce(nativeReceipt).mockResolvedValueOnce(nativeReceipt).mockResolvedValueOnce({ matches: [] });
  const picked = await importChatAgentKnowledgeFile('C:/fixtures/目录.MD');
  const attached = await importChatAgentKnowledgeAttachment('conversation', 'attachment');
  const files = normalizeChatAgentKnowledgeFiles([picked, attached]);
  expect(files).toEqual([nativeReceipt]);
  await searchChatAgentKnowledge(files, '工业设计', 3, new AbortController().signal);
  expect(native.mock.calls).toEqual([
    ['chat_agent_knowledge_import', { path: 'C:/fixtures/目录.MD' }],
    ['chat_agent_knowledge_import_attachment', { conversationId: 'conversation', attachmentId: 'attachment' }],
    ['chat_agent_knowledge_search', { fileIds: [nativeReceipt.id], query: '工业设计', limit: 3 }],
  ]);
});

it('rejects identifiers the native store cannot read', () => {
  expect(normalizeChatAgentKnowledgeFiles([
    { ...nativeReceipt, id: '41d14e74-419c-4cb4-bf0c-000000000001' },
    { ...nativeReceipt, id: '../unrelated-file' },
  ])).toEqual([]);
});
