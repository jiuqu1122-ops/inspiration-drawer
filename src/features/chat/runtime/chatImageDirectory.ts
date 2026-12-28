import { MAX_CHAT_VISION_IMAGES } from '../context/chatRequestSize';
import { explicitlyResetsVisualContext } from '../context/chatVisualIntent';
import type { ChatMessage, ChatMessagePage, ChatVisionAttachment } from '../model/chatTypes';
import type { DshProductToolDefinition } from '../tools/dshProductRegistry';
import { describeChatImages, imageAttachments } from './chatHistoricalAttachments';

export const LIST_CHAT_IMAGES = 'list_chat_images';
export const listChatImagesTool: DshProductToolDefinition = { type: 'function', function: {
  name: LIST_CHAT_IMAGES,
  description: '需要更早的图片时，向前翻阅本会话中 edit_image 目录以外的图片。只返回定位信息，不上传图片。hasMore 为真时可以再次调用。用返回的 attachmentId 指定原图。',
  parameters: { type: 'object', additionalProperties: false, required: [], properties: {} },
} };

export function imageDirectoryEntries(images: readonly ChatVisionAttachment[]) {
  return describeChatImages(images).map((entry, index) => ({ ...entry, attachmentId: images[index].id }));
}

type Cursor = { beforeCreatedAt: number; beforeId?: string };

// Each invocation advances a host-owned cursor, never a model-supplied
// conversation, filename or SQL offset. The cache belongs to one active turn.
export function earlierImageDirectory(
  current: ChatMessage, catalog: readonly ChatVisionAttachment[],
  read: (cursor: Cursor) => Promise<ChatMessagePage>,
) {
  let cursor: Cursor | undefined = { beforeCreatedAt: current.createdAt, beforeId: current.id };
  const seen = new Set(catalog.map(image => image.id));
  const pending: ChatVisionAttachment[] = [];
  const listed: ChatVisionAttachment[] = [];
  let busy = false;
  async function next() {
    if (busy) throw new Error('正在读取上一页图片目录，请等待结果。');
    busy = true;
    try {
      // Bound the work per call even through long stretches of text.
      for (let i = 0; cursor && i < 3 && pending.length < MAX_CHAT_VISION_IMAGES; i++) {
        const page = await read(cursor);
        const nextTime = page.nextBeforeCreatedAt;
        cursor = page.hasMore && nextTime != null && (nextTime < cursor.beforeCreatedAt
          || (nextTime === cursor.beforeCreatedAt && page.nextBeforeId && page.nextBeforeId !== cursor.beforeId))
          ? { beforeCreatedAt: nextTime, beforeId: page.nextBeforeId ?? undefined } : undefined;
        for (const message of [...page.messages].reverse()) {
          if (message.conversationId !== current.conversationId || message.id === current.id || message.createdAt > current.createdAt) continue;
          for (const image of imageAttachments(message).reverse()) {
            if (seen.has(image.id)) continue;
            seen.add(image.id);
            pending.push(image);
          }
          if (message.role === 'user' && explicitlyResetsVisualContext(message.content)) {
            cursor = undefined;
            break;
          }
        }
      }
      const batch = pending.splice(0, MAX_CHAT_VISION_IMAGES).reverse();
      listed.push(...batch);
      return { items: imageDirectoryEntries(batch), hasMore: !!cursor || pending.length > 0 };
    } finally {
      busy = false;
    }
  }
  return { next, listed };
}
