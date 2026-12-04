import type { ChatAttachment, ChatMessage } from '../chat/model/chatTypes';
import type { ChatVisionAttachmentResolution } from '../chat/attachments/chatVisionAttachmentResolver';
import { isChatSvg } from '../chat/attachments/chatLocalFileAttachments';
import { RequiredChatVisionError } from '../chat/context/chatContextBuilder';
import { estimateDataUrlBytes, isChatReferenceObjectKey, MAX_CHAT_VISION_IMAGES, MAX_INLINE_VISION_BYTES } from '../chat/context/chatRequestSize';

export const rhinoReferenceImages = (message: ChatMessage) => message.attachments
  .filter(item => item.type === 'image' || (item.type === 'file' && isChatSvg(item)))
  .map(item => ({ ...item, type: 'image' as const }));

export const reviewableRhinoImage = (url: unknown): url is string => typeof url === 'string'
  && (isChatReferenceObjectKey(url) || (/^data:image\/(?:png|jpeg|webp);base64,/i.test(url)
    && estimateDataUrlBytes(url) <= MAX_INLINE_VISION_BYTES));

type Resolve = (attachment: ChatAttachment) => Promise<string | ChatVisionAttachmentResolution>;

/** Keep the complete user-selected group until admission, then reuse each resolved image once. */
export async function resolveRhinoReferenceGroup(images: ChatAttachment[], resolve?: Resolve): Promise<Resolve> {
  if (images.length > MAX_CHAT_VISION_IMAGES) {
    throw new RequiredChatVisionError(`这组共有 ${images.length} 张参考图，一轮最多可传入 ${MAX_CHAT_VISION_IMAGES} 张。第 ${MAX_CHAT_VISION_IMAGES + 1} 张起超出限制，本轮未提交评审。请分批发送。`);
  }
  const results = await Promise.all(images.map(async image => {
    try {
      const result = await resolve?.(image);
      return typeof result === 'string' ? result : result?.url;
    } catch { return undefined; }
  }));
  const missing = images.flatMap((_, i) => reviewableRhinoImage(results[i]) ? [] : [i + 1]);
  if (missing.length) throw new RequiredChatVisionError(`第 ${missing.join('、')} 张参考图未能读取或上传为可评审图像。请重新附上这些原图，本轮未提交评审。`);
  const byId = new Map(images.map((image, i) => [image.id, results[i]!]));
  return async image => byId.get(image.id) ?? '';
}
