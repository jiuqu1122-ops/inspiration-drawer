import { invoke } from '@tauri-apps/api/core';
import { blobToDataUrl } from '../../../utils/canvasImageData';
import type { PendingChatAttachment } from '../model/chatTypes';
import { chatLocalAssetUrl } from './chatLocalAssetUrl';

async function localImagePath(source: string) {
  if (!/^(?:https?:|data:|blob:|asset:)/i.test(source)) return source;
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
  return localPath;
}

export async function prepareChatImageAttachment(attachment: PendingChatAttachment) {
  if (attachment.type !== 'image') return attachment;
  let metadata: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(attachment.metadataJson || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
  } catch { /* Older canvas items may have no structured metadata. */ }
  const prepare = async (source: string) => {
    const path = await localImagePath(source);
    const { fileVersion } = await invoke<{ fileVersion: { totalBytes: number } }>(
      'chat_file_attachment_metadata', { path, imageSource: true },
    );
    if (!Number.isSafeInteger(fileVersion?.totalBytes) || fileVersion.totalBytes < 0) {
      throw new Error('无法读取原图大小，请重新添加图片。');
    }
    return { ...attachment, path, ...(path !== attachment.path && { thumbnailPath: path }),
      metadataJson: JSON.stringify({ ...metadata, fileVersion }) };
  };
  const source = attachment.path.trim();
  try {
    return await prepare(source);
  } catch (error) {
    const fallback = typeof metadata.canvasImageSource === 'string' && metadata.canvasImageSource.trim();
    if (!fallback || fallback === source) throw error;
    return prepare(fallback);
  }
}
