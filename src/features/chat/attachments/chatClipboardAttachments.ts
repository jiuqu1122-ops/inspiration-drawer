import { invoke } from '@tauri-apps/api/core';
import { assertChatLocalFileSize } from './chatLocalFileAttachments';
const chunkBytes = 512 * 1024;
const imageExtensions = new Map([
  ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'],
  ['image/gif', 'gif'], ['image/bmp', 'bmp'], ['image/avif', 'avif'],
]);

export function getChatClipboardPaste(data: DataTransfer) {
  const files = Array.from(data.files);
  if (!files.length) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length) return { kind: 'files' as const, files };
  if (data.types.includes('text/plain') || data.types.includes('text/html')) {
    return { kind: 'text' as const };
  }
  return { kind: 'native' as const };
}

async function streamAttachment(
  file: File, name: string, signal: AbortSignal, progress: (bytes: number) => void,
): Promise<string> {
  const nativePath = (file as File & { path?: string }).path;
  if (nativePath) {
    progress(file.size);
    return nativePath;
  }
  const id = await invoke<string>('chat_attachment_upload_begin', { name, size: file.size });
  try {
    for (let offset = 0; offset < file.size; offset += chunkBytes) {
      signal.throwIfAborted();
      const chunk = new Uint8Array(await file.slice(offset, offset + chunkBytes).arrayBuffer());
      signal.throwIfAborted();
      const next = await invoke<number>('chat_attachment_upload_chunk', chunk, {
        headers: { 'x-chat-upload': id, 'x-chat-offset': String(offset) },
      });
      if (next !== offset + chunk.length) throw new Error('附件分块保存位置不正确');
      progress(chunk.length);
    }
    signal.throwIfAborted();
    return await invoke<string>('chat_attachment_upload_finish', { id });
  } catch (error) {
    await invoke('chat_attachment_upload_cancel', { id }).catch(() => {});
    throw error;
  }
}

export async function saveChatAttachmentFiles(
  files: File[], signal: AbortSignal, onProgress: (fraction: number) => void,
) {
  const paths: string[] = [];
  const errors: string[] = [];
  const total = files.reduce((sum, file) => sum + Math.max(file.size, 1), 0);
  let loaded = 0;
  for (const file of files) {
    if (signal.aborted) break;
    const extension = imageExtensions.get(file.type);
    const name = file.name.trim() || (extension ? `剪贴板图片.${extension}` : '本地附件');
    const before = loaded;
    try {
      assertChatLocalFileSize(file.size, name);
      paths.push(await streamAttachment(file, name, signal, bytes => {
        loaded += bytes;
        onProgress(loaded / total);
      }));
    } catch (error) {
      if (signal.aborted) break;
      errors.push(`${name}：${String(error)}`);
    }
    loaded = before + Math.max(file.size, 1);
    onProgress(loaded / total);
  }
  return { paths, error: errors.join('；'), cancelled: signal.aborted };
}
