import { invoke } from '@tauri-apps/api/core';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { saveResultAs as save } from '../../settings/saveResultAs';
import { writeFile } from '@tauri-apps/plugin-fs';
import { conversationDisplayTitle } from '../model/chatConversationTitle';
import type { ChatConversation, ChatMessageStatus } from '../model/chatTypes';

const SEARCH_CONCURRENCY = 4;
type ProjectedMessage = { id: string; role: 'user' | 'assistant'; text: string; status: ChatMessageStatus | 'unknown' };
type Transcript = { conversationId: string; title: string; messages: ProjectedMessage[] };

/** Only the IDs already selectable in this history list are tested. One boolean per native-bound conversation. */
export async function searchChatSessionHistory(query: string, conversationIds: readonly string[], signal: AbortSignal) {
  const term = query.trim();
  const matches = new Set<string>();
  if (!term) return matches;
  if ([...term].length > 128) throw new Error('搜索词最多 128 个字符。');
  const ids = [...new Set(conversationIds)];
  let next = 0;
  let stopped = false;
  const search = async () => {
    while (!stopped && next < ids.length) {
      signal.throwIfAborted();
      const conversationId = ids[next++];
      const result = await invoke<{ matched: boolean }>('desktop_harness_capability', {
        conversationId, request: { operation: 'session_history_search', query: term },
      });
      signal.throwIfAborted();
      if (typeof result?.matched !== 'boolean') throw new Error('会话搜索返回了无效结果。');
      if (result.matched) matches.add(conversationId);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(SEARCH_CONCURRENCY, ids.length) }, search));
    return matches;
  } finally { stopped = true; } // On failure/cancellation, do not enqueue the rest of the list.
}

async function readTranscript(conversationId: string) {
  const result = await invoke<Transcript>('desktop_harness_capability', {
    conversationId, request: { operation: 'session_project_transcript' },
  });
  if (result?.conversationId !== conversationId) throw new Error('会话投影与所选历史不符。');
  if (typeof result.title !== 'string' || !Array.isArray(result.messages) || result.messages.some(message => !message
    || (message.role !== 'user' && message.role !== 'assistant') || typeof message.text !== 'string'
    || typeof message.id !== 'string' || !Object.prototype.hasOwnProperty.call(statusLabels, message.status))) {
    throw new Error('会话正文投影格式无效。');
  }
  return result;
}

const statusLabels: Record<ProjectedMessage['status'], string> = {
  completed: '', cancelled: '（已停止）', error: '（出错）', streaming: '（未完成）', unknown: '（状态未知）',
};

function transcriptText({ conversationId, title, messages }: Transcript, includeIds: boolean) {
  const label = conversationDisplayTitle({ title, firstUserMessage: messages.find(message => message.role === 'user')?.text }) || '会话';
  const blocks = messages.map(message => {
    const speaker = message.role === 'user' ? '你' : '助手';
    return `${speaker}${statusLabels[message.status]}${includeIds ? ` · ${message.id}` : ''}\n${message.text}`;
  });
  return [includeIds ? `${label}\n会话 ID：${conversationId}` : label,
    ...(blocks.length ? blocks : ['（没有已保存的用户或助手正文）'])].join('\n\n');
}

export async function copyChatSessionText(conversationId: string) {
  await writeText(transcriptText(await readTranscript(conversationId), false));
}

/** Explicit local text export, not a replacement for the lossless Drawer log ZIP. */
export async function exportChatSessionText(conversation: ChatConversation) {
  const safeTitle = conversationDisplayTitle(conversation).replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').trim();
  const filename = [...safeTitle].slice(0, 64).join('') || '会话';
  const path = await save({ defaultPath: `${filename}-对话正文.txt`, filters: [{ name: '对话正文', extensions: ['txt'] }] });
  if (!path) return;
  const text = transcriptText(await readTranscript(conversation.id), true);
  await writeFile(path, new TextEncoder().encode(text));
}
