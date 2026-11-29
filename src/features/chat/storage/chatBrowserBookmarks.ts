import { useSyncExternalStore } from 'react';

const bookmarkKey = 'workbench-browser-bookmarks';
const changeEvent = 'workbench-browser-bookmarks-changed';
let cachedValue: string | null | undefined;
let cachedUrls: string[] = [];

function normalizeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    return;
  }
}

function readBookmarks(): string[] {
  try {
    const raw = localStorage.getItem(bookmarkKey);
    if (raw !== cachedValue) {
      const values: unknown = JSON.parse(raw || '[]');
      cachedUrls = Array.isArray(values) ? [...new Set(values.flatMap(value => normalizeUrl(value) || []))] : [];
      cachedValue = raw;
    }
    return cachedUrls;
  } catch {
    return cachedUrls;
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

export function setChatBrowserBookmark(value: string, saved: boolean) {
  const url = normalizeUrl(value);
  if (!url) return;
  const urls = readBookmarks().filter(item => item !== url);
  localStorage.setItem(bookmarkKey, JSON.stringify(saved ? [url, ...urls] : urls));
  window.dispatchEvent(new Event(changeEvent));
}

export function chatBrowserBookmarkLabel(url: string) {
  const { host, pathname } = new URL(url);
  return host + (pathname === '/' ? '' : pathname);
}
