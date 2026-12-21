import { invoke } from '@tauri-apps/api/core';
import { getGeneratedFilesFromToolCall, parseChatToolResult, isSuccessfulFileResult, isStoredFilePath,
  type ChatMessage, type ChatToolCall, createChatId } from '../model/chatTypes';
import type { StudioView } from './chatRequestIntent';

// Do not walk past a failed or newer write to render an unrelated revision.
export function latestStudioModel(messages: readonly ChatMessage[], conversationId: string) {
  for (const message of [...messages].reverse()) {
    if (message.conversationId !== conversationId || message.role !== 'assistant') continue;
    for (const call of [...message.toolCalls].reverse()) {
      if (call.toolName === 'rhino_headless_export') {
        const result = parseChatToolResult(call.resultJson);
        if (message.status !== 'completed' || call.messageId !== message.id || !isSuccessfulFileResult(result)
          || result.source !== 'rhino' || result.draft || result.desktopVerification !== 'passed'
          || (result.readback as {verified?: boolean} | undefined)?.verified !== true) return;
        const files = getGeneratedFilesFromToolCall(call).filter(file => file.format === '3dm' && /\.3dm$/i.test(file.path));
        return files.length === 1 ? files[0].path : undefined;
      }
      if (call.toolName === 'rhino_live_document_export' || call.toolName === 'rhino_headless_build'
        || call.toolName === 'rhino_native_run_python' || call.toolName === 'rhino_native_execute_python') return;
    }
  }
}

// A standalone request can only use the last verified export of this thread.
// Pass neither user text nor a model-selected path to the native renderer.
export async function renderStudioView(conversationId: string, messageId: string, path: string, view: StudioView,
  signal: AbortSignal) {
  const createdAt = Date.now();
  const title = view === 'product' ? '产品效果图' : '装配爆炸图';
  signal.throwIfAborted();
  const image = await invoke<string | null>('chat_rhino_model_preview', { conversationId, path, view });
  signal.throwIfAborted();
  if (!isStoredFilePath(image) || !/\.png$/i.test(image)) throw new Error('无法从这段对话的 3DM 文件生成效果图，原模型未改动。');
  const call: ChatToolCall = {
    id: createChatId('rhino-studio'), messageId, toolName: 'rhino_studio_preview', status: 'completed',
    createdAt, completedAt: Date.now(), argumentsJson: JSON.stringify({ view }),
    resultJson: JSON.stringify({ source: 'blender-cycles', view, media: [{ type: 'image', name: title + '.png', path: image }] }),
  };
  return { call, content: '已用 Blender Cycles 从上次交付的 3DM 生成' + title + '，原模型未改动。' };
}
