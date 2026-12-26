import { invoke } from '@tauri-apps/api/core';
import type { BufferItem } from '../types';
import { getStableAiImageResultSource } from './aiImageResultRecovery';
import { saveResultAs } from './settings/saveResultAs';

type DownloadImage = Pick<BufferItem, 'id' | 'name' | 'path' | 'url' | 'sourceUrl' | 'originalUrl' | 'thumbnail'>
  & Partial<Pick<BufferItem, 'createdAt' | 'content'>> & { sourcePath?: string; originalPath?: string };
type ImageOptions = {
  feature?: string;
  dir?: string;
  restore?: (url: string) => Promise<string>;
  onFetching?: () => void;
};
type ResolvedImage = { source: string; name: string; stable?: string };

const suffix = /\.(png|jpe?g|gif|webp|avif|bmp|svg|tiff?|heic|heif|ico)$/i;
const isRemote = (value: string) => /^https?:\/\//i.test(value) && !/^https?:\/\/asset\.localhost(?:\/|$)/i.test(value);

function extension(value?: string) {
  if (!value) return '';
  if (/^data:/i.test(value)) {
    const mime = /^data:image\/([\w+.-]+)[;,]/i.exec(value)?.[1].toLowerCase();
    return mime === 'svg+xml' ? 'svg' : mime && suffix.test('.' + mime) ? mime : '';
  }
  const path = /^(?:https?:|file:|asset:|blob:)/i.test(value) ? value.split(/[?#]/, 1)[0] : value;
  return suffix.exec(path)?.[1].toLowerCase() || '';
}

function localIdentity(value: string) {
  if (/^(?:data:|blob:)/i.test(value) || isRemote(value)) return value;
  let local = value;
  if (/^(?:asset:|file:|https?:\/\/asset\.localhost\/)/i.test(value)) {
    const encoded = value.replace(/^(?:asset:(?:\/\/localhost\/)?|file:\/\/\/?|https?:\/\/asset\.localhost\/)/i, '');
    try { local = decodeURIComponent(encoded.split(/[?#]/, 1)[0]); } catch { return value; }
  }
  return local.replace(/\\/g, '/').replace(/^\/(?=[a-z]:)/i, '').toLowerCase();
}

function originalSources(item: DownloadImage) {
  const thumb = item.thumbnail?.trim();
  const seen = new Set(thumb ? [localIdentity(thumb)] : []);
  const sources: string[] = [];
  const content = item.content?.trim();
  for (const raw of [item.path, item.url, item.originalPath, item.sourcePath, item.originalUrl, item.sourceUrl,
    content && /^(?:data:image\/|https?:\/\/|blob:|asset:|file:)/i.test(content) ? content : '']) {
    const value = raw?.trim();
    if (!value) continue;
    const identity = localIdentity(value);
    if (seen.has(identity) || /\/thumbs\/\d+\/[^/]+\.jpg$/i.test(identity)) continue;
    seen.add(identity);
    sources.push(value);
  }
  return sources;
}

function generatedResult(sources: string[]) {
  for (const source of sources) {
    if (!isRemote(source)) continue;
    const stable = getStableAiImageResultSource(source);
    if (stable) return stable;
  }
  return '';
}

function automaticName(name: string) {
  return /^(?:\d{10,}_)?(?:canvas[_-]ai[_-]|chat[_-](?:ai|image)[_-]|generated[_-]output[_-])[\w-]{16,}$/i.test(name)
    || /^(?:[a-f\d]{64}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})(?:_\d+)?$/i.test(name)
    || /^(?:AI generated image #\d+|生成图片|AI 生成图片|generated-output)$/i.test(name);
}

function generatedName(item: DownloadImage, seed: string) {
  const created = new Date(item.createdAt || Date.now());
  const date = Number.isFinite(created.getTime()) ? created : new Date();
  const two = (value: number) => String(value).padStart(2, '0');
  const day = String(date.getFullYear()) + two(date.getMonth() + 1) + two(date.getDate());
  const time = two(date.getHours()) + two(date.getMinutes()) + two(date.getSeconds());
  const unique = (item.id || seed).replace(/[^a-z0-9]/gi, '').slice(-6).toLowerCase();
  return ['生成图片', day, time, unique].filter(Boolean).join('-');
}

/** Only the suggested filename changes. A receipt may still reference the full task ID. */
export function imageDownloadName(item: DownloadImage, resolved?: string) {
  const sources = originalSources(item);
  const stable = generatedResult(sources);
  const label = item.name?.trim() || item.content?.trim() || '';
  const filename = /^(?:data:|blob:|https?:|asset:|file:)/i.test(label) ? '' : label;
  const localName = !stable && item.path && !/^(?:data:|blob:|https?:|asset:|file:)/i.test(item.path)
    ? item.path.split(/[\\/]/).pop() : '';
  const stem = (filename || localName || '').replace(suffix, '');
  const ext = extension(resolved) || extension(stable) || sources.map(extension).find(Boolean) || extension(filename) || 'png';
  let base = automaticName(stem) || (!stem && stable)
    ? generatedName(item, stem)
    : stem || '图片';
  base = Array.from(base.replace(/[<>:"/\\|?*]/g, '_').replace(/\p{Cc}/gu, '_').trim())
    .slice(0, 96).join('').replace(/[.\s]+$/g, '') || '图片';
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base)) base = '_' + base;
  return base + '.' + ext;
}

// Only browser-created blobs require webview reads. HTTPS, asset URLs and native
// paths stay in the native downloader to avoid CORS, asset scope and memory limits.
async function inlineBlob(url: string) {
  const response = await fetch(url);
  const blob = await response.blob();
  if (!response.ok || !blob.size || !blob.type.startsWith('image/')) throw new Error('invalid_image_blob');
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(blob);
  });
}

async function checkedGeneratedFile(item: DownloadImage, path: string, stable: string): Promise<ResolvedImage | undefined> {
  const mime = await invoke<string | null>('generated_image_file_mime', { path }).catch(() => null);
  if (!mime || !/^image\/(?:png|jpe?g|gif|webp|avif)$/.test(mime)) return;
  const ext = mime === 'image/jpeg' && extension(path) !== 'jpeg' ? 'jpg' : mime.slice('image/'.length);
  return { source: path, name: imageDownloadName(item, path).replace(suffix, '.' + ext), stable };
}

export async function resolveOriginalImage(item: DownloadImage, options: ImageOptions = {}): Promise<ResolvedImage> {
  const sources = originalSources(item);
  const stable = generatedResult(sources);
  const original = (source: string) => ({ source, name: imageDownloadName(item, source) });
  for (const path of sources) {
    if (isRemote(path) || /^(?:data:|blob:)/i.test(path)) continue;
    if (stable) {
      const checked = await checkedGeneratedFile(item, path, stable);
      if (checked) return checked;
    } else if (await invoke<string>('path_kind', { path }).catch(() => 'missing') === 'file') return original(path);
  }
  const inline = sources.find(value => /^data:image\//i.test(value));
  if (!stable && inline) return original(inline);
  const url = stable || sources.find(isRemote);
  if (url) {
    options.onFetching?.();
    try {
      const cached = stable && options.restore
        ? await options.restore(stable)
        : await invoke<string>('cache_web_image', {
          url, name: imageDownloadName(item, url), dir: options.dir || undefined,
          generatedResult: !!stable,
        });
      const path = cached?.trim();
      if (path) {
        if (!stable) return original(path);
        const checked = await checkedGeneratedFile(item, path, stable);
        if (checked) return checked;
      }
    } catch {
      // A full or unavailable cache must not block a direct save to a different drive.
    }
    return original(url);
  }
  const blob = sources.find(value => /^blob:/i.test(value));
  if (blob) return original(await inlineBlob(blob));
  throw new Error('original_image_missing');
}

const licenseError = /^(?:feature_not_licensed|not_licensed|expired|malformed_license|invalid_signature|machine_mismatch|product_mismatch|invalid_public_key):/;

export async function saveResolvedImage({ source, stable }: ResolvedImage, dest: string, feature?: string) {
  const save = (path: string) => invoke('save_item_source_as', { source: path, dest, itemType: 'image', feature });
  try {
    await save(source);
  } catch (error) {
    // A cached original can disappear while the user chooses a destination.
    // Do not repeat an authorization failure, a target write error or an inconclusive probe.
    const message = error instanceof Error ? error.message : String(error);
    if (!stable || licenseError.test(message) || /^io_error:/.test(message)
      || !/^(?:unsupported source:|original_image_missing)|\(os error 2\)/i.test(message)) throw error;
    const mime = await invoke<string | null>('generated_image_file_mime', { path: source }).catch(() => undefined);
    if (mime !== null) throw error;
    await save(stable);
  }
}

export async function saveOriginalImageAs(item: DownloadImage, options: ImageOptions = {}) {
  const image = await resolveOriginalImage(item, options);
  const defaultPath = image.name;
  const ext = defaultPath.slice(defaultPath.lastIndexOf('.') + 1);
  const dest = await saveResultAs({ defaultPath, filters: [{ name: ext.toUpperCase() + ' 图片', extensions: [ext] }] });
  if (!dest) return false;
  await saveResolvedImage(image, dest, options.feature);
  return true;
}

export function manualSaveError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (licenseError.test(message)) {
    return '保存失败，' + message.slice(message.indexOf(':') + 1).trim();
  }
  if (/os error 3\b/i.test(message)) return '找不到文件夹，请检查磁盘连接或选择其他保存位置。';
  if (/original_image_missing|unsupported source|invalid_image_blob|os error 2\)/i.test(message)) return '找不到原图，请检查原文件或重新加载图片。';
  if (/HTTP.*\b(?:404|410)\b/i.test(message)) return '原图链接已失效，请从生成记录恢复原图后重试。';
  if (/os error (?:112|28)\)|磁盘.*不足|no space/i.test(message)) return '磁盘空间不足，请更换保存位置。';
  if (/os error (?:5|13|32|33)\)|permission denied|access is denied|拒绝访问/i.test(message)) return '文件被占用或目录不可写，请换个名称或保存位置。';
  if (/os error 206\)|路径过长|too long/i.test(message)) return '保存路径太长，请缩短文件名或选择较浅的目录。';
  if (/下载|HTTP|fetch|network|timeout|timed out/i.test(message)) return '原图下载失败，请检查网络后重试。';
  return '保存失败，请检查文件名、保存位置和磁盘空间。';
}
