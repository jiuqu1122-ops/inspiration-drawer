import type { BufferItem } from '../types';
import type { CanvasAiGeneratedOutput } from './canvasModel';

export type GeneratedImageDrawerOptions = {
  canvasId?: string;
  origin?: 'canvas' | 'chat';
  cachePath?: Promise<string>;
  onOutputCachePatch?: (outputId: string, matchSources: string[], patch: Partial<CanvasAiGeneratedOutput>) => void;
  canvasOutputClientRequestId?: string;
};

const chatCacheListeners = new Map<string, Set<(asset: BufferItem) => void>>();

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
