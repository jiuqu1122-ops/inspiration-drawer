import { invoke } from '@tauri-apps/api/core';
import { blobToDataUrl } from '../../../utils/canvasImageData';
import type { PendingChatAttachment } from '../model/chatTypes';
import { chatLocalAssetUrl } from './chatLocalAssetUrl';

export async function prepareChatImageAttachment(attachment: PendingChatAttachment) {
  if (attachment.type !== 'image') return attachment;
  const source = attachment.path.trim();
  if (!source || !/^(?:https?:|data:|blob:|asset:)/i.test(source)) return attachment;
  let localPath = '';
  const asset = chatLocalAssetUrl(source);
  if (!asset && /^https?:\/\//i.test(source)) {
    localPath = await invoke<string>('cache_web_image', {
      url: source,
      name: `chat-attachment-${Date.now()}`,
    });
  } else {
    let dataUrl = source;
    if (!source.startsWith('data:')) {
      if (asset) {
        dataUrl = await invoke<string>('read_local_image_data_url', { path: source });
      } else {
        const response = await fetch(source);
        if (!response.ok) throw new Error('读取图片附件失败');
        dataUrl = await blobToDataUrl(await response.blob());
      }
    }
    const encodedType = dataUrl.match(/^data:image\/([a-zA-Z0-9.+-]+)[;,]/)?.[1]?.toLowerCase();
    const extension = encodedType === 'jpeg' ? 'jpg' : encodedType === 'svg+xml' ? 'svg' : encodedType || 'png';
    localPath = await invoke<string>('save_dropped_file', {
      fileName: `chat-attachment-${Date.now()}.${extension}`,
      dataUrl,
    });
  }
  return { ...attachment, path: localPath, thumbnailPath: localPath };
}
