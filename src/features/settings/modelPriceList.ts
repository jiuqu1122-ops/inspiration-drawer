import { invoke } from '@tauri-apps/api/core';
import { z } from 'zod';

const priceModel = z.object({
  id: z.string().trim().min(1),
  displayName: z.string().trim().min(1),
  modality: z.enum(['chat', 'image', 'video']),
  rates: z.array(z.object({
    label: z.string().trim().min(1),
    price: z.string().regex(/^(?:0|[1-9]\d{0,16})(?:\.\d{1,6})?$/),
    unit: z.enum(['百万 Token', '次', '张', '条', '秒']),
  })),
});
export type PriceModel = z.infer<typeof priceModel>;
type Snapshot = {
  models: PriceModel[];
  fetchedAt: string | null;
  refreshing: boolean;
  error: string | null;
};

const cacheKey = 'drawer_model_price_list_v1';
const response = z.object({ models: z.array(priceModel) });
const cache = response.extend({
  attemptedDay: z.string(),
  fetchedAt: z.iso.datetime().nullable(),
  failed: z.boolean(),
});
const failure = '价格表更新失败，请检查网络和登录状态后手动刷新。';

function loadCache(): z.infer<typeof cache> {
  try {
    const stored = localStorage.getItem(cacheKey);
    if (stored) return cache.parse(JSON.parse(stored));
  } catch { /* Ignore invalid data or disabled local storage. */ }
  return { models: [], attemptedDay: '', fetchedAt: null, failed: false };
}

const saved = loadCache();
let attemptedDay = saved.attemptedDay;
let snapshot: Snapshot = {
  models: saved.models, fetchedAt: saved.fetchedAt, refreshing: false, error: saved.failed ? failure : null,
};
let pending: Promise<void> | undefined;
const listeners = new Set<() => void>();

function update(next: Snapshot) {
  snapshot = next;
  try {
    const { models, fetchedAt, refreshing, error } = snapshot;
    // Record the attempt before invoking the network, including interrupted startups.
    localStorage.setItem(cacheKey, JSON.stringify({ attemptedDay, models, fetchedAt, failed: refreshing || !!error }));
  } catch { /* Keep today's prices in memory when persistence is unavailable. */ }
  listeners.forEach(listener => listener());
}

function fetchPrices(force: boolean): Promise<void> {
  if (pending) return pending;
  const now = new Date();
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].join('-');
  if (!force && attemptedDay === day) return Promise.resolve();
  attemptedDay = day;
  pending = Promise.resolve().then(async () => {
    let next: Snapshot;
    try {
      const { models } = response.parse(await invoke('get_cloud_price_list'));
      next = { models, fetchedAt: new Date().toISOString(), refreshing: false, error: null };
    } catch {
      next = { ...snapshot, refreshing: false, error: failure };
    }
    pending = undefined;
    update(next);
  });
  update({ ...snapshot, refreshing: true, error: null });
  return pending;
}

export const modelPriceList = {
  start: () => fetchPrices(false),
  refresh: () => fetchPrices(true),
  getSnapshot: () => snapshot,
  subscribe: (notify: () => void) => {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  },
};
