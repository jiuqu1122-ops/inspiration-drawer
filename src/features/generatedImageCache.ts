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
export type ChatImageTransfer = 'downloading' | 'failed' | { path: string };
const chatTransferListeners = new Map<string, Set<(source: string, state: ChatImageTransfer) => void>>();
// A failed transfer can settle before the message is mounted. Remember only
// recent immutable result keys, never local paths or temporary signed URLs.
const recentChatFailures = new Map<string, string>();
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
  recentChatFailures.delete(id);
  chatTransferListeners.get(id)?.forEach(notify => notify(entry.source, 'downloading'));
  void entry.path.then(path => {
    if (chatDownloads.get(id) !== entry) return;
    chatDownloads.delete(id);
    if (!path && getStableAiImageResultSource(entry.source)) {
      recentChatFailures.set(id, entry.source);
      if (recentChatFailures.size > 256) recentChatFailures.delete(recentChatFailures.keys().next().value!);
    }
    chatTransferListeners.get(id)?.forEach(notify => notify(entry.source, path ? { path } : 'failed'));
  });
}

export function pendingChatImageCache(id: string, source: string): Promise<string> | undefined {
  const entry = chatDownloads.get(id);
  return entry && entry.source === (getStableAiImageResultSource(source) || source) ? entry.path : undefined;
}

// Keep a single transfer visible through network backoff. Only the durable
// result endpoint is replayable. Never retry the paid generation here.
export function startChatImageDownload(id: string, source: string, download: () => Promise<string>, initial?: Promise<string>) {
  const active = pendingChatImageCache(id, source);
  if (active) {
    void initial?.catch(() => {});
    return active;
  }
  const stable = getStableAiImageResultSource(source);
  const run = async () => {
    let request = initial ?? download();
    if (!stable) return request;
    for (const delay of [2000, 5000, 15000]) {
      const path = await request.catch(() => '');
      if (path) return path;
      await new Promise<void>(resolve => setTimeout(resolve, delay));
      if (pendingChatImageCache(id, stable) !== tracked) return '';
      request = download();
    }
    return request;
  };
  const transfer = run();
  trackChatImageCache(id, source, transfer);
  const tracked = pendingChatImageCache(id, source);
  return transfer;
}

export function subscribeToChatImageTransfer(id: string, source: string, receive: (state?: ChatImageTransfer) => void) {
  const expected = getStableAiImageResultSource(source) || source;
  const notify = (current: string, state: ChatImageTransfer) => receive(expected === current ? state : undefined);
  const listeners = chatTransferListeners.get(id) ?? new Set();
  listeners.add(notify);
  chatTransferListeners.set(id, listeners);
  receive(pendingChatImageCache(id, expected) ? 'downloading' : recentChatFailures.get(id) === expected ? 'failed' : undefined);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) chatTransferListeners.delete(id);
  };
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
  if (asset.path && recentChatFailures.has(asset.id)
    && recentChatFailures.get(asset.id) === getStableAiImageResultSource(asset.sourceUrl || asset.originalUrl || asset.url)) {
    recentChatFailures.delete(asset.id);
  }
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
