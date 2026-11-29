import { invoke } from '@tauri-apps/api/core';
import type { ChatConversation } from '../model/chatTypes';

export async function exportChatWorkspace(conversation: ChatConversation) {
  return invoke<{ files: number; missing: string[] } | null>('chat_export_workspace', { conversationId: conversation.id });
}
