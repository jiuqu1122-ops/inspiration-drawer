import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { getAssetById } from '../../../services/assetsApi';
import type { BufferItem } from '../../../types';
import { getStableAiImageResultSource } from '../../aiImageResultRecovery';
import { pendingChatImageCache, restoreChatImagePath, startChatImageDownload, subscribeToCachedChatImage } from '../../generatedImageCache';
import { chatLocalAssetUrl } from '../attachments/chatLocalAssetUrl';
import { getChatAccountScope } from '../storage/chatAccountScope';

function remoteSource(value?: string) {
  const source = typeof value === 'string' && value.trim();
  if (!source || !/^https?:\/\//i.test(source) || chatLocalAssetUrl(source)) return;
  return getStableAiImageResultSource(source) || source;
}

// A remote <img> may render even when the webview cannot read its bytes
// cross-origin. Reuse the native original download on reload and Save As.
export async function downloadChatOriginal(id: string | undefined, source?: string, oldPath?: string, media?: { id: string; path?: string }) {
  const stable = getStableAiImageResultSource(source);
  if (!stable) return '';
  const owner = getChatAccountScope();
  // Some early receipts have a media ID but never had a drawer asset.
  const key = id || media?.id;
  const active = key && pendingChatImageCache(key, stable);
  const download = () => invoke<string>('cache_web_image', {
    generatedResult: true, url: stable, name: '生成图片',
  });
  const path = await (active || (key ? startChatImageDownload(key, stable, download, undefined, media?.path || oldPath) : download()));
  if (owner !== getChatAccountScope()) return '';
  if (!active && path && id) restoreChatImagePath(id, stable, path, convertFileSrc(path), oldPath);
  return path || '';
}

// A saved row may only retain a native path. If it still has remote provenance,
// never borrow a different result that later reused this output ID.
export function matchingChatImageAsset(id: string, url: string | undefined, asset?: BufferItem | null): asset is BufferItem {
  if (!asset || asset.id !== id || asset.type !== 'image') return false;
  const expected = remoteSource(url);
  if (!expected) return true;
  const source = remoteSource(asset.sourceUrl) || remoteSource(asset.originalUrl) || remoteSource(asset.url) || remoteSource(asset.content);
  return !source || source === expected;
}

// The generator can return an HTTPS receipt before its shared drawer download
// finishes. Listen before reading to close the race without starting another save.
function savedImagePath(id: string, url: string, signal: AbortSignal, requested: boolean) {
  return new Promise<string | undefined>(resolve => {
    const pending = pendingChatImageCache(id, url);
    let settled = false;
    const cancel = () => finish();
    const finish = (path?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      unsubscribe();
      resolve(path && !/^(?:https?:|data:|blob:|asset:)/i.test(path) ? path : undefined);
    };
    const accept = (asset: BufferItem | null) => {
      if (matchingChatImageAsset(id, url, asset) && asset.path?.trim()) finish(asset.path);
    };
    const unsubscribe = subscribeToCachedChatImage(id, accept);
    // Publishing a cloud result must not wait indefinitely for a local copy.
    // An explicit inspection, however, needs the bytes from this exact transfer.
    const timer = requested ? undefined : setTimeout(cancel, pending ? 30_000 : 1500);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    else if (pending) void pending.then(path => finish(path || undefined), cancel);
    else void getAssetById(id).then(async asset => {
      accept(asset);
      if (!requested || settled) return;
      // A manual inspection can recover a missed download from its stable
      // result URL, never by resubmitting the paid generation.
      if (asset && !matchingChatImageAsset(id, url, asset)) return cancel();
      finish(await downloadChatOriginal(id, url));
    }).catch(cancel);
  });
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// Resolve only missing original paths, before the runtime pins the first
// verification reference. A thumbnail is never evidence of a saved original.
export async function resolveChatImageReceipt(result: unknown, signal: AbortSignal, requestedId?: string) {
  if (!record(result) || signal.aborted || result.cancelled) return result;
  const resolveImage = async (item: unknown) => {
    if (!record(item) || item.path || (item.type ?? item.mediaType ?? 'image') !== 'image') return item;
    const id = String(item.assetId || item.drawerItemId || '').trim();
    if (requestedId && id !== requestedId && item.id !== requestedId) return item;
    const url = String(item.url || item.sourceUrl || '').trim();
    if (!id || !remoteSource(url)) return item;
    const path = await savedImagePath(id, url, signal, !!requestedId);
    return path ? { ...item, path } : item;
  };
  const resolveGroup = async (group: unknown) => {
    if (!record(group)) return group;
    const key = Array.isArray(group.media) ? 'media' : 'outputs';
    const items = group[key];
    return Array.isArray(items) ? { ...group, [key]: await Promise.all(items.map(resolveImage)) } : group;
  };
  if (Array.isArray(result.media) || Array.isArray(result.outputs)) return resolveGroup(result);
  if (Array.isArray(result.results)) return { ...result, results: await Promise.all(result.results.map(resolveGroup)) };
  return result;
}
