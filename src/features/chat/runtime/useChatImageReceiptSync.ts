import { useEffect, useMemo, type RefObject } from 'react';
import { getStableAiImageResultSource } from '../../aiImageResultRecovery';
import { subscribeToSavedChatOriginals, type SavedChatOriginal } from '../../generatedImageCache';
import { chatLocalAssetUrl } from '../attachments/chatLocalAssetUrl';
import {
  generatedMediaEntries, isGeneratedMediaTool, parseChatToolResult,
  type ChatMessage, type ChatToolCall,
} from '../model/chatTypes';
import { upsertChatToolCall } from '../storage/chatStorage';
import type { KeyedSerialTaskQueue } from './chatModelSelection';

type PatchMessage = (id: string, update: (message: ChatMessage) => ChatMessage) => void;

function matchingReceipt(call: ChatToolCall, saved: SavedChatOriginal) {
  if (!isGeneratedMediaTool(call.toolName) || call.toolName === 'generate_video' || !call.resultJson) return;
  // Avoid parsing every historical image payload for each sibling download.
  if (!call.resultJson.includes(saved.id) && !saved.id.startsWith(call.id + ':media:')) return;
  const receipt = parseChatToolResult(call.resultJson);
  if (!receipt || typeof receipt !== 'object') return;
  const entries = generatedMediaEntries(receipt as Record<string, unknown>);
  const matches = entries.filter((entry, index): entry is Record<string, unknown> => {
    if (!entry || typeof entry !== 'object') return false;
    const item = entry as Record<string, unknown>;
    if ((item.type || item.mediaType || 'image') !== 'image') return false;
    const id = item.assetId || item.drawerItemId || item.id || `${call.id}:media:${index}`;
    if (id !== saved.id || item.path === saved.path || (item.path && item.path !== saved.oldPath)) return false;
    const url = String(item.url || item.sourceUrl || '').trim();
    const stable = getStableAiImageResultSource(String(item.sourceUrl || '')) || getStableAiImageResultSource(url);
    if (stable) return stable === saved.source;
    // Older local-only receipts may have lost the result URL. An ID alone
    // cannot authorize replacing a file that has since moved or been edited.
    return url === saved.source || (!!saved.oldPath && item.path === saved.oldPath && (!url || !!chatLocalAssetUrl(url)));
  });
  if (matches.length === 1) return { receipt, item: matches[0] };
}

export function createChatImageReceiptSync(
  cache: RefObject<Map<string, ChatMessage>>,
  currentSession: () => boolean,
  patchMessage: PatchMessage,
  queueWrite: KeyedSerialTaskQueue,
) {
  const pending = new Map<string, { messageId: string; conversationId: string; callId: string; image: SavedChatOriginal }>();
  const flush = () => {
    if (!currentSession()) { pending.clear(); return; }
    for (const [key, entry] of pending) {
      const { messageId, conversationId, callId, image } = entry;
      const message = cache.current.get(messageId);
      // Let the active turn finish writing its own full receipt first.
      if (message?.status === 'streaming') continue;
      pending.delete(key);
      if (!message || message.conversationId !== conversationId) continue;
      const call = message.toolCalls.find(item => item.id === callId && item.messageId === messageId);
      if (!call || !['completed', 'error', 'cancelled'].includes(call.status)) continue;
      const matched = matchingReceipt(call, image);
      if (!matched) continue;
      const { item, receipt } = matched;
      item.path = image.path;
      if (!item.url || chatLocalAssetUrl(String(item.url))) item.url = image.source;
      const patched = { ...call, resultJson: JSON.stringify(receipt) };
      patchMessage(messageId, current => ({ ...current,
        toolCalls: current.toolCalls.map(item => item === call ? patched : item) }));
      // Serialise sibling completions. A newer snapshot already includes the
      // earlier files, and a removed/replaced call must never be recreated.
      void queueWrite(messageId, async () => {
        if (currentSession() && cache.current.get(messageId)?.toolCalls.includes(patched)) {
          await upsertChatToolCall(patched);
        }
      }).catch(error => console.warn('保存对话原图路径失败', error));
    }
  };
  const accept = (image: SavedChatOriginal) => {
    if (!currentSession()) return;
    for (const message of cache.current.values()) {
      if (message.role !== 'assistant') continue;
      for (const call of message.toolCalls) {
        if (call.messageId !== message.id || !matchingReceipt(call, image)) continue;
        pending.set(JSON.stringify([message.id, call.id, image.id]), {
          messageId: message.id, conversationId: message.conversationId, callId: call.id, image,
        });
      }
    }
    flush();
  };
  return { accept, flush };
}

export function useChatImageReceiptSync(...args: Parameters<typeof createChatImageReceiptSync>) {
  const [cache, currentSession, patchMessage, queueWrite] = args;
  const sync = useMemo(() => createChatImageReceiptSync(cache, currentSession, patchMessage, queueWrite),
    [cache, currentSession, patchMessage, queueWrite]);
  useEffect(() => subscribeToSavedChatOriginals(sync.accept), [sync]);
  useEffect(sync.flush);
}
