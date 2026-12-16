import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import type { FloatingNoteSnapshot } from '../types';
import { blobToDataUrl } from '../utils/canvasImageData';

const inline = (source?: string) => /^(?:data:image\/|blob:)/i.test(source ?? '');

export class NoteImageSaveError extends Error {
  constructor(readonly cause: unknown) {
    super('便签图片保存失败，请检查磁盘空间和写入权限。');
  }
}

// WebViews share the small localStorage quota. Only persist a reference to image
// bytes, including when an old snapshot is opened again. Native storage dedupes
// by content, so re-pinning a pasted image reuses the same file.
export async function prepareFloatingNoteImage(note: FloatingNoteSnapshot, mode: 'new' | 'saved' = 'saved'): Promise<FloatingNoteSnapshot> {
  if (note.type !== 'image') return note;
  const sources = [note.url, note.path, note.content];
  const embedded = sources.find(source => /^data:image\//i.test(source ?? '')) ?? sources.find(inline);
  const preview = note.thumbnail;
  if (!embedded && !inline(preview)) return note;
  const save = async (source: string) => {
    let dataUrl = source;
    if (/^blob:/i.test(source)) {
      const response = await fetch(source);
      if (!response.ok) throw new Error('图片地址已失效');
      dataUrl = await blobToDataUrl(await response.blob());
    }
    const type = dataUrl.match(/^data:image\/([a-z0-9.+-]+)[;,]/i)?.[1]?.toLowerCase();
    if (!type) throw new Error('无效的图片数据');
    // The MIME subtype comes from the image source, not a trusted file name.
    const extension = type === 'jpeg' ? 'jpg' : type === 'svg+xml' ? 'svg'
      : /^(png|apng|gif|webp|avif|jpg|bmp|ico|tiff?|heic|heif|jxl)$/.test(type) ? type : 'png';
    const path = await invoke<string>('save_dropped_file', { fileName: 'note-image.' + extension, dataUrl });
    if (!path) throw new Error('图片保存后没有返回路径');
    return path;
  };

  // The short, URL-encoded SVG used during screen capture is replaced as soon
  // as capture finishes. Do not leave temporary placeholder files in uploads.
  if (embedded && embedded === note.url && /^data:image\/svg\+xml;charset=utf-8,/i.test(embedded)
    && embedded.length < 4096 && !preview && !note.path && !inline(note.content)) return note;

  const next = { ...note };
  try {
    if (embedded) {
      const path = await save(embedded).catch(error => {
        // Only a temporary blob may be discarded when a local source remains.
        // A saved data URL can be the last copy if the original file moved.
        if (/^blob:/i.test(embedded) && note.path && !inline(note.path)) return undefined;
        throw error;
      });
      if (!next.path || inline(next.path)) next.path = path;
      if (inline(next.url) || (path && next.path !== path)) next.url = path ? convertFileSrc(path) : undefined;
      if (inline(next.content)) next.content = '图片';
    }
    if (preview && inline(preview)) {
      if (preview === embedded) next.thumbnail = undefined;
      else if (!next.url && !next.path) {
        next.path = await save(preview);
        next.thumbnail = undefined;
      } else {
        // A saved preview may be the only remaining copy of a moved file.
        next.thumbnail = await save(preview).then(path => convertFileSrc(path)).catch(error => {
          if (mode === 'saved' && /^data:image\//i.test(preview)) throw error;
          return undefined;
        });
      }
    }
  } catch (error) {
    throw new NoteImageSaveError(error);
  }
  return next;
}
