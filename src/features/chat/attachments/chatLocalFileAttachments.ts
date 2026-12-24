import type { BufferItem } from '../../../types';
import type { PendingChatAttachment } from '../model/chatTypes';
import { createChatId } from '../model/chatTypes';
import { nativeFileKind } from './nativeFileKinds';
import { MAX_CHAT_VISION_IMAGES } from '../context/chatRequestSize';

export const SUPPORTED_CHAT_LOCAL_FILE_EXTENSIONS = [
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif',
  'json', 'workflow', 'canvas', 'txt', 'md', 'markdown', 'csv', 'tsv', 'pdf',
  'doc', 'docx', 'xls', 'xlsx', 'xlsm', 'xlsb', 'pptx', 'odt', 'ods', 'odp',
  'log', 'xml', 'yaml', 'yml', 'toml', 'ini', 'html', 'htm', 'svg', 'css',
  'js', 'jsx', 'ts', 'tsx', 'py', 'rs', 'go', 'java', 'c', 'cpp', 'h', 'cs',
  'rb', 'php', 'sh', 'ps1', 'sql', 'jsonl', 'ipynb', 'rtf',
] as const;

export const MAX_CHAT_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_MESSAGE_IMAGE_BYTES = 200 * 1024 * 1024;
export const CHAT_LOCAL_PATH_DROP_EVENT = 'inspiration-chat-local-path-drop';
export type ChatLocalAttachmentType = 'image' | 'workflow' | 'file' | 'video' | 'audio';

const IMAGE_MIME_TYPES: Record<string, string> = {
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

const FILE_MIME_TYPES: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  rtf: 'application/rtf',
  zip: 'application/zip',
  tar: 'application/x-tar',
  tgz: 'application/gzip',
  gz: 'application/gzip',
};

const getExtension = (path: string) => {
  const source = String(path || '').trim();
  const pathname = /^[a-z][a-z\d+.-]*:\/\//i.test(source) ? source.split(/[?#]/, 1)[0] : source.split('?', 1)[0];
  const fileName = pathname.split(/[\\/]/).pop() || '';
  const match = fileName.match(/\.([^.]+)$/);
  return match?.[1]?.toLowerCase() || '';
};

export const getChatLocalFileExtension = getExtension;
export const CHAT_ATTACHMENT_TARGET = '[data-chat-attachment-target], [data-asset-drop-target]';
export const CHAT_ATTACHMENT_DROP = 'chat-attachment-drop';
export const CHAT_ATTACHMENT_HOVER = 'chat-attachment-hover';

export type ChatAttachmentDrop = { paths: string[]; imageUrls?: string[]; drawerItemId?: string };
type ChatDropPoint = { x: number; y: number };
let activeHoverTarget: Element | null = null;

const chatDropTargetAt = ({ x, y }: ChatDropPoint) => document.elementFromPoint(x, y)?.closest(CHAT_ATTACHMENT_TARGET) ?? null;

export function updateChatAttachmentHover(point?: ChatDropPoint) {
  const target = point ? chatDropTargetAt(point) : null;
  if (target === activeHoverTarget) return;
  activeHoverTarget?.dispatchEvent(new CustomEvent(CHAT_ATTACHMENT_HOVER, { detail: false }));
  activeHoverTarget = target;
  target?.dispatchEvent(new CustomEvent(CHAT_ATTACHMENT_HOVER, { detail: true }));
}

export function routeChatAttachmentDrop(point: ChatDropPoint, detail: ChatAttachmentDrop) {
  if (!detail.paths.length && !detail.imageUrls?.length && !detail.drawerItemId) return false;
  const target = detail.drawerItemId
    ? document.elementFromPoint(point.x, point.y)?.closest('[data-asset-drop-target]')
    : chatDropTargetAt(point);
  return target?.dispatchEvent(new CustomEvent(CHAT_ATTACHMENT_DROP, { detail, cancelable: true })) === false;
}

export const getChatAttachmentType = (path: string): ChatLocalAttachmentType => {
  const native = nativeFileKind(path);
  if (native === 'video' || native === 'audio') return native;
  const extension = getExtension(path);
  if (extension in IMAGE_MIME_TYPES) return 'image';
  if (extension === 'workflow' || extension === 'canvas') return 'workflow';
  return 'file';
};

export const getChatAttachmentMimeType = (path: string) => {
  const extension = getExtension(path);
  return IMAGE_MIME_TYPES[extension]
    || (extension === 'workflow' || extension === 'canvas' ? 'application/json' : FILE_MIME_TYPES[extension] || 'application/octet-stream');
};

export const isChatSvg = (attachment: Pick<PendingChatAttachment, 'path' | 'mimeType' | 'metadataJson'>) =>
  attachment.mimeType?.split(';')[0].toLowerCase() === 'image/svg+xml'
  || /^data:image\/svg\+xml[;,]/i.test(attachment.path)
  || getExtension(attachment.path) === 'svg'
  || getExtension(chatLocalAttachmentName(attachment)) === 'svg';

export const chatLocalAttachmentName = (attachment: Pick<PendingChatAttachment, 'path' | 'metadataJson'>) => {
  try {
    const metadata = JSON.parse(attachment.metadataJson || '{}');
    if (typeof metadata?.fileName === 'string' && metadata.fileName.trim()) return metadata.fileName;
  } catch { /* Older attachments have no file name metadata. */ }
  return attachment.path.split(/[\\/]/).pop() || '附件';
};

export function assertChatLocalFileSize(size: number, name: string) {
  if (getChatAttachmentType(name) === 'image' && size > MAX_CHAT_IMAGE_BYTES) {
    throw new Error(`“${name}”超过单张图片上限 50 MiB。`);
  }
}

export function checkChatImages(items: readonly PendingChatAttachment[]) {
  let count = 0;
  let total = 0;
  for (const item of items) {
    if (item.type !== 'image') continue;
    if (++count > MAX_CHAT_VISION_IMAGES) throw new Error(`每条消息最多添加 ${MAX_CHAT_VISION_IMAGES} 张图片。`);
    let size = item.droppedFile?.size;
    try { size ??= JSON.parse(item.metadataJson || '{}')?.fileVersion?.totalBytes; }
    catch { /* Some older canvas attachments have no file metadata. */ }
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) continue;
    if (size > MAX_CHAT_IMAGE_BYTES) throw new Error(`“${chatLocalAttachmentName(item)}”超过单张图片上限 50 MiB。`);
    total += size;
    if (total > MAX_MESSAGE_IMAGE_BYTES) throw new Error('每条消息的图片总大小不能超过 200 MiB。');
  }
}

export async function prepareMessageAttachments<T extends PendingChatAttachment>(
  items: T[], prepare?: (item: T) => Promise<T>,
): Promise<T[]> {
  checkChatImages(items);
  if (!prepare) return items;
  // Each file may start a native storage worker. Bound concurrency, not the batch.
  const prepared: T[] = [];
  for (let i = 0; i < items.length; i += 2) {
    prepared.push(...await Promise.all(items.slice(i, i + 2).map(prepare)));
  }
  checkChatImages(prepared);
  return prepared;
}

export const createDroppedChatAttachment = (file: File): PendingChatAttachment => {
  assertChatLocalFileSize(file.size, file.name);
  const id = createChatId('chat-attachment');
  return {
    id,
    type: getChatAttachmentType(file.name),
    path: `chat-drop://${id}`,
    mimeType: getChatAttachmentMimeType(file.name),
    metadataJson: JSON.stringify({ fileName: file.name }),
    droppedFile: file,
  };
};

export function routeChatLocalPathDrop(paths: string[], point?: { x: number; y: number }): boolean {
  if (!paths.length || !point || typeof document === 'undefined' || !document.elementFromPoint) return false;
  const composer = document.elementFromPoint(point.x, point.y)?.closest('[data-chat-file-drop]');
  if (!composer || composer.closest('[aria-hidden="true"]')) return false;
  return !composer.dispatchEvent(new CustomEvent(CHAT_LOCAL_PATH_DROP_EVENT, { detail: paths, cancelable: true }));
}

export function drawerAttachmentSource(item: BufferItem) {
  return (item.path || item.url || (item.type === 'image' && /^(?:https?:\/\/|data:image\/)/i.test(item.content) ? item.content : '')).trim();
}

export function createDrawerChatAttachments(items: BufferItem[], existing: PendingChatAttachment[]) {
  const bySource = new Map(items.filter(item => !item.isDirectory && ['image', 'video', 'file'].includes(item.type))
    .map(item => [drawerAttachmentSource(item), item]));
  return createPendingChatAttachments([...bySource.keys()], existing).map(attachment => {
    const asset = bySource.get(attachment.path)!;
    return {
      ...attachment,
      type: asset.type === 'image' || asset.type === 'video' ? asset.type : attachment.type,
      thumbnailPath: asset.thumbnail,
      metadataJson: JSON.stringify({ drawerItemId: asset.id, name: asset.name }),
    };
  });
}

export const createPendingChatAttachments = (
  paths: string[],
  existing: PendingChatAttachment[] = [],
  maxCount = Infinity,
): PendingChatAttachment[] => {
  const known = new Set(existing.map(item => item.path));
  const remaining = Math.max(0, maxCount - existing.length);
  return paths
    .map(path => String(path || '').trim())
    .filter(path => {
      if (!path || known.has(path)) return false;
      known.add(path);
      return true;
    })
    .slice(0, remaining)
    .map(path => ({
      id: createChatId('chat-attachment'),
      type: getChatAttachmentType(path),
      path,
      mimeType: getChatAttachmentMimeType(path),
    } satisfies PendingChatAttachment));
};
