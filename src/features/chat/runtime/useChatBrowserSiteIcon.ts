import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';

const storageKey = 'workbench-browser-site-icons-v1';
const maxStorageChars = 192 * 1024;
const lifetime = 7 * 24 * 60 * 60_000;
const failedLifetime = 5 * 60_000;
type Icon = { origin: string; expires: number; icon?: string };
type Stored = { key: string; expires: number; icon: string };
const memory = new Map<string, Icon>();
const waiting = new Map<string, Set<(icon: Icon) => void>>();
const queue: string[] = [];
let active = 0;
let stored: Stored[] | undefined;

// Filter obvious private addresses before IPC. Native also checks the actual
// DNS answers and every redirect before connecting.
function publicHost(host: string) {
  if (host.startsWith('[')) {
    const [left, right] = host.slice(1, -1).split('::');
    const parts = (value: string) => value ? value.split(':').map(x => parseInt(x, 16)) : [];
    const head = parts(left), tail = parts(right);
    const [a, b, c, , e, f] = [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail];
    return a >= 0x2000 && a <= 0x3fff && a !== 0x2002 && a !== 0x3ffe
      && !(a === 0x2001 && (b <= 0x1ff || b === 0xdb8)) && !(a === 0x3fff && b <= 0xfff)
      && !(a === 0x2620 && b === 0x4f && c === 0x8000) && !((e === 0 || e === 0x200) && f === 0x5efe);
  }
  if (/^[\d.]+$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    return a > 0 && a < 224 && a !== 10 && a !== 127 && !(a === 100 && b >= 64 && b <= 127)
      && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && b === 168)
      && !/^(?:192\.(?:0\.[02]|31\.196|52\.193|88\.99|175\.48)|198\.(?:1[89]\.\d+|51\.100)|203\.0\.113)\./.test(host)
      && host !== '168.63.129.16';
  }
  return host.length <= 253 && host.includes('.')
    && !/\.(?:localhost|localdomain|local|lan|internal|intranet|home|corp|test|example|invalid|onion|arpa|alt)$/.test(host)
    && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function siteOrigin(value: string) {
  try {
    const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
    if (!authority || authority.includes('@') || /[\s\\\p{Cc}]/u.test(value)) return;
    const url = new URL(value);
    if (!url.username && !url.password && !url.port && publicHost(url.hostname.replace(/\.$/, ''))) return url.origin;
  } catch { /* A malformed bookmark still gets its normal fallback icon. */ }
}

function isIcon(value: unknown): value is string {
  // Native decodes the source favicon (including ICO) to a small PNG.
  return typeof value === 'string' && value.length <= 64 * 1024 && value.length > 80
    && (value.length - 'data:image/png;base64,'.length) % 4 === 0
    && /^data:image\/png;base64,iVBORw0KGgoAAAANSUhEUg[A-Za-z0-9+/]+={0,2}$/.test(value);
}

function savedIcons() {
  if (!stored) {
    try {
      const raw = localStorage.getItem(storageKey);
      const rows = raw && raw.length <= maxStorageChars ? JSON.parse(raw) : [];
      const now = Date.now();
      if (Array.isArray(rows)) stored = rows.slice(0, 24).filter(row =>
        typeof row?.key === 'string' && /^[0-9a-f]{64}$/.test(row.key) && isIcon(row.icon)
        && Number.isSafeInteger(row.expires) && row.expires > now && row.expires <= now + lifetime)
        .map(({ key, icon, expires }) => ({ key, icon, expires }));
    } catch { /* Optional cache. */ }
  }
  return stored ??= [];
}

async function load(origin: string): Promise<Icon> {
  let key: string | undefined;
  try {
    // Never persist a second list of visited URLs, paths or query parameters.
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(origin));
    key = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
    const hit = savedIcons().find(row => row.key === key && row.expires > Date.now());
    if (hit) return { origin, icon: hit.icon, expires: hit.expires };
  } catch { /* A missing Web Crypto API only disables persistent caching. */ }
  let icon: unknown;
  try { icon = await invoke<string | null>('chat_browser_site_icon', { origin }); } catch { /* Offline. */ }
  if (!isIcon(icon)) return { origin, expires: Date.now() + failedLifetime };
  const expires = Date.now() + lifetime;
  if (key) {
    const next = [{ key, icon, expires }, ...savedIcons().filter(row => row.key !== key && row.expires > Date.now())].slice(0, 24);
    let payload = JSON.stringify(next);
    while (payload.length > maxStorageChars) { next.pop(); payload = JSON.stringify(next); }
    stored = next;
    try { localStorage.setItem(storageKey, payload); } catch { /* Keep the memory cache. */ }
  }
  return { origin, icon, expires };
}

function drain() {
  while (active < 4 && queue.length) {
    const origin = queue.shift()!;
    const listeners = waiting.get(origin)!;
    if (!listeners.size) { waiting.delete(origin); continue; }
    active++;
    void load(origin).then(result => {
      memory.delete(origin);
      memory.set(origin, result);
      if (memory.size > 64) memory.delete(memory.keys().next().value!);
      active--;
      waiting.delete(origin);
      listeners.forEach(update => update(result));
      drain();
    });
  }
}

export function useChatBrowserSiteIcon(url: string): string | undefined {
  const origin = siteOrigin(url);
  const [result, setResult] = useState<Icon>();
  useEffect(() => {
    if (!origin) return;
    const cached = memory.get(origin);
    if (cached && cached.expires > Date.now()) { setResult(cached); return; }
    if (!waiting.has(origin)) {
      waiting.set(origin, new Set());
      queue.push(origin);
    }
    const listeners = waiting.get(origin)!;
    listeners.add(setResult);
    drain();
    return () => { listeners.delete(setResult); };
  }, [origin]);
  if (!origin) return;
  // Expiry governs new lookups. It should not make a mounted icon disappear.
  if (result?.origin === origin) return result.icon;
  const entry = memory.get(origin);
  return entry && entry.expires > Date.now() ? entry.icon : undefined;
}
