import type { BufferItem } from '../types';
import type { PatchGeneratedAsset } from '../hooks/useDrawerAssetCache';
import type { CanvasAiGeneratedOutput } from './canvasModel';
import { getStableAiImageResultSource } from './aiImageResultRecovery';

// Only the stable result key is carried over. Never forward a provider's
// temporary credentials or redirect parameters to the fallback endpoint.
export function directGeneratedImageUrl(source?: string | null): string {
  const stable = getStableAiImageResultSource(source);
  return stable ? `${stable}?delivery=direct` : '';
}

export type GeneratedImageDrawerOptions = {
  canvasId?: string;
  origin?: 'canvas' | 'chat';
  cachePath?: Promise<string>;
  onOutputCachePatch?: (outputId: string, matchSources: string[], patch: Partial<CanvasAiGeneratedOutput>) => void;
  canvasOutputClientRequestId?: string;
};

const chatCacheListeners = new Map<string, Set<(asset: BufferItem) => void>>();
const chatDownloads = new Map<string, { source: string; path: Promise<string> }>();
const restoreListeners = new Set<PatchGeneratedAsset>();

// Use the drawer's existing persistence queue. A manual retry must never
// recreate a removed asset, or attach an old download to a replacement image.
export function subscribeToChatImageRestores(patch: PatchGeneratedAsset) {
  restoreListeners.add(patch);
  return () => { restoreListeners.delete(patch); };
}

export function restoreChatImagePath(id: string, stable: string, path: string, localUrl: string, oldPath?: string) {
  const matches = (asset: BufferItem) => asset.id === id && asset.type === 'image'
    && (!asset.path || asset.path === oldPath)
    && getStableAiImageResultSource(asset.sourceUrl || asset.originalUrl || asset.url || asset.content) === stable;
  for (const patch of restoreListeners) patch(id, matches, { path, url: localUrl, sourceUrl: stable });
}

// A verification receipt may arrive before the drawer has persisted the file.
// Share that exact transfer, never another asset with a similar name.
export function trackChatImageCache(id: string, source: string, cache: Promise<string>) {
  if (!id || !/^https:\/\//i.test(source)) return;
  const entry = { source: getStableAiImageResultSource(source) || source, path: cache.catch(() => '') };
  chatDownloads.set(id, entry);
  void entry.path.then(() => {
    if (chatDownloads.get(id) === entry) chatDownloads.delete(id);
  });
}

export function pendingChatImageCache(id: string, source: string): Promise<string> | undefined {
  const entry = chatDownloads.get(id);
  return entry && entry.source === (getStableAiImageResultSource(source) || source) ? entry.path : undefined;
}

export function subscribeToCachedChatImage(id: string, notify: (asset: BufferItem) => void) {
  const listeners = chatCacheListeners.get(id) ?? new Set();
  listeners.add(notify);
  chatCacheListeners.set(id, listeners);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) chatCacheListeners.delete(id);
  };
}

export function notifyCachedChatImage(asset: BufferItem) {
  chatCacheListeners.get(asset.id)?.forEach(notify => notify(asset));
}

// The download continues even if Chat has already delivered the HTTPS result.
export async function waitForChatImageCache<T>(cache: Promise<T>, remainingMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      cache,
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), Math.max(0, remainingMs));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export const getGeneratedImageCacheSource = (item: Partial<BufferItem>) => (
  item.sourceUrl
  || item.originalUrl
  || item.url
  || item.path
  || ''
).trim();

export const isLocalGeneratedImageSource = (value?: string | null) => {
  const source = String(value || '').trim();
  return !!source && (
    /^asset:/i.test(source)
    || /^file:/i.test(source)
    || source.includes('asset.localhost')
    || /^[a-zA-Z]:[\\/]/.test(source)
    || source.startsWith('\\\\')
  );
};

/**
 * A generated image with a local path is already durable. Its remote provenance
 * must not make the drawer download and hash the same image a second time.
 */
export const shouldCacheGeneratedImageAgain = (item: Partial<BufferItem>) => {
  if (String(item.path || '').trim()) return false;
  const source = getGeneratedImageCacheSource(item);
  return !!source && !isLocalGeneratedImageSource(source);
};
