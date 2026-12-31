import { useSyncExternalStore } from 'react';

export type BrowserBookmark = { url: string; name?: string };

const bookmarkKey = 'workbench-browser-bookmarks';
const changeEvent = 'workbench-browser-bookmarks-changed';
let cachedValue: string | null | undefined;
let cachedBookmarks: BrowserBookmark[] = [];

function normalizeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    return;
  }
}

function readBookmarks(): BrowserBookmark[] {
  try {
    const raw = localStorage.getItem(bookmarkKey);
    if (raw !== cachedValue) {
      const values: unknown = JSON.parse(raw || '[]');
      const entries = new Map<string, BrowserBookmark>();
      for (const item of Array.isArray(values) ? values : []) {
        // Existing star bookmarks are plain strings. Only named shortcuts need extra metadata.
        const url = normalizeUrl(typeof item === 'string' ? item : item?.url);
        if (!url || entries.has(url)) continue;
        const name = typeof item?.name === 'string' ? item.name.trim() : '';
        entries.set(url, name ? { url, name } : { url });
      }
      cachedBookmarks = [...entries.values()];
      cachedValue = raw;
    }
    return cachedBookmarks;
  } catch {
    return cachedBookmarks;
  }
}

function subscribe(listener: () => void) {
  const sync = (event: StorageEvent) => { if (event.key === bookmarkKey || event.key === null) listener(); };
  window.addEventListener('storage', sync);
  window.addEventListener(changeEvent, listener);
  return () => {
    window.removeEventListener('storage', sync);
    window.removeEventListener(changeEvent, listener);
  };
}

export function useChatBrowserBookmarks() {
  return useSyncExternalStore(subscribe, readBookmarks, readBookmarks);
}

export function setChatBrowserBookmark(value: string, saved: boolean, name?: string) {
  const url = normalizeUrl(value);
  if (!url) return false;
  const previous = readBookmarks();
  const next = previous.filter(item => item.url !== url);
  if (saved) next.unshift({ url, name: name?.trim() || previous.find(item => item.url === url)?.name });
  localStorage.setItem(bookmarkKey, JSON.stringify(next.map(item => item.name ? item : item.url)));
  window.dispatchEvent(new Event(changeEvent));
  return true;
}

export function chatBrowserBookmarkLabel({ url, name }: BrowserBookmark) {
  if (name) return name;
  const { host, pathname } = new URL(url);
  return host.replace(/^www\./i, '') + (pathname === '/' ? '' : pathname);
}
