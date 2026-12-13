import { invoke } from '@tauri-apps/api/core';
import type { ChatAttachment, PendingChatAttachment } from '../model/chatTypes';
import { isInlineChatAttachmentText, readableChatAttachmentName } from './chatAttachmentPages';
import { chatLocalAttachmentName, MAX_CHAT_LOCAL_FILE_BYTES } from './chatLocalFileAttachments';

type FileVersion = { totalBytes: number; modifiedAt?: [number, number] | null };
type FileImage = { attachmentId: string; mimeType: string; fileVersion: FileVersion };
type Metadata = {
  fileVersion?: FileVersion;
  fileImage?: FileImage;
  dshFile?: { attachmentId: string; bytes: number; name: string };
};

function metadataFor(attachment: PendingChatAttachment): Metadata {
  try { return JSON.parse(attachment.metadataJson || '{}') || {}; }
  catch { return {}; }
}

export function isChatFileImageCandidate(attachment: PendingChatAttachment) {
  if (attachment.type !== 'file' || !/^(?:application\/octet-stream)?$/i.test(attachment.mimeType || '')) return false;
  const path = attachment.path;
  // Accept native drive paths, including Windows extended-length paths, and local Unix paths.
  if (!/^(?:(?:\\\\\?\\)?[a-z]:[\\/]|\/(?!\/))/i.test(path)) return false;
  const name = path.split(/[\\/]/).pop();
  return !!name && !/[.:]/.test(name) && !/[.:]/.test(chatLocalAttachmentName(attachment));
}

function matchesVersion(a: FileVersion, b?: FileVersion) {
  return !!b && Number.isSafeInteger(a.totalBytes) && a.totalBytes > 0 && a.totalBytes <= MAX_CHAT_LOCAL_FILE_BYTES
    && a.totalBytes === b.totalBytes && a.modifiedAt?.[0] === b.modifiedAt?.[0]
    && a.modifiedAt?.[1] === b.modifiedAt?.[1];
}

export function verifiedFileImage(attachment: PendingChatAttachment) {
  const { fileImage, fileVersion, dshFile } = metadataFor(attachment);
  if (!fileImage || !fileVersion || !matchesVersion(fileVersion, fileImage.fileVersion)
    || !/^sha256:[0-9a-f]{64}$/.test(fileImage.attachmentId)
    || !/^image\/(?:jpeg|png|webp|gif|bmp)$/.test(fileImage.mimeType)
    || (dshFile && (dshFile.attachmentId !== fileImage.attachmentId || dshFile.bytes !== fileVersion.totalBytes))) return;
  return fileImage;
}

function promoteChatFileImage<T extends PendingChatAttachment>(attachment: T): T {
  if (!isChatFileImageCandidate(attachment)) return attachment;
  const proof = verifiedFileImage(attachment);
  return proof ? { ...attachment, type: 'image', mimeType: proof.mimeType } : attachment;
}

export async function prepareFileAttachment(attachment: PendingChatAttachment): Promise<PendingChatAttachment> {
  if (!readableChatAttachmentName(attachment)) return attachment;
  const stored = await invoke<{ path: string; reference: Metadata['dshFile'] } | null>(
    'desktop_harness_store_chat_attachment', { path: attachment.path },
  );
  const path = stored?.path ?? attachment.path;
  const detectImage = isChatFileImageCandidate(attachment);
  const fileMetadata = () => invoke<Record<string, unknown>>('chat_file_attachment_metadata', {
    path, ...(detectImage && { detectImage }),
  });
  const metadata = isInlineChatAttachmentText(path)
    ? await invoke<Record<string, unknown>>('chat_read_text_attachment', { path }).catch(fileMetadata)
    : await fileMetadata();
  const prior = metadataFor(attachment);
  delete prior.fileImage;
  return promoteChatFileImage({ ...attachment, path,
    metadataJson: JSON.stringify({ ...prior, ...metadata, ...(stored && { dshFile: stored.reference }) }),
  });
}

// Only retry the selected user attachment. Don't scan the history or re-import a changed path.
export async function recoverChatFileImage(attachment: ChatAttachment): Promise<ChatAttachment> {
  if (!isChatFileImageCandidate(attachment)) return attachment;
  const metadata = metadataFor(attachment);
  const version = metadata.fileVersion;
  if (!version || !Number.isInteger(version.totalBytes) || version.totalBytes < 16
    || version.totalBytes > MAX_CHAT_LOCAL_FILE_BYTES || (!version.modifiedAt && !metadata.dshFile)) return attachment;
  try {
    const { fileImage } = await invoke<Metadata>('chat_file_attachment_metadata', {
      path: attachment.path, detectImage: true, expectedVersion: version,
    });
    if (!fileImage) return attachment;
    const result = promoteChatFileImage({ ...attachment, metadataJson: JSON.stringify({ ...metadata, fileImage }) });
    return result.type === 'image' ? result : attachment;
  } catch { return attachment; }
}
