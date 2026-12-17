import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const storage = new Map<string, string>();
const rates = [{ label: '缓存命中', price: '0', unit: '百万 Token' }];
const chat = { id: 'chat-a', displayName: '模型 A', modality: 'chat', rates };
const video = { id: 'video-b', displayName: '模型 B', modality: 'video', rates: [{ label: '720p', price: '1.25', unit: '秒' }] };
const image = { id: 'image-c', displayName: '模型 C', modality: 'image', rates: [] };
const firstLaunch = new Date(2026, 11, 17, 23, 55);

async function restart() {
  vi.resetModules();
  return (await import('./modelPriceList')).modelPriceList;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(firstLaunch);
  storage.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('coalesces concurrent loads and keeps only public fields, including zero and unavailable prices', async () => {
  const store = await restart();
  const changed = vi.fn();
  const unsubscribe = store.subscribe(changed);
  vi.mocked(invoke).mockResolvedValueOnce({
    models: [{ ...chat, aliases: ['private'], rates: [{ ...rates[0], cost: 'private' }] }, video, image],
  });
  const pending = store.start();
  expect(store.getSnapshot().refreshing).toBe(true);
  await Promise.all([pending, store.start(), store.refresh()]);
  expect(invoke).toHaveBeenCalledExactlyOnceWith('get_cloud_price_list');
  expect(store.getSnapshot()).toEqual({
    models: [chat, video, image], fetchedAt: firstLaunch.toISOString(), refreshing: false, error: null,
  });
  expect([...storage.values()].join('')).not.toContain('private');
  expect(changed).toHaveBeenCalledTimes(2);
  unsubscribe();
  const snapshot = store.getSnapshot();
  await store.start();
  expect(store.getSnapshot()).toBe(snapshot);
  vi.mocked(invoke).mockResolvedValueOnce({ models: [] });
  await store.refresh();
  expect(store.getSnapshot().models).toEqual([]);
  expect(changed).toHaveBeenCalledTimes(2);
});

it('keeps a single local-day snapshot across restarts until refresh or the next local day', async () => {
  vi.mocked(invoke)
    .mockResolvedValueOnce({ models: [chat] })
    .mockResolvedValueOnce({ models: [video] })
    .mockResolvedValueOnce({ models: [image] });
  await (await restart()).start();
  const second = await restart();
  await second.start();
  expect(second.getSnapshot().models).toEqual([chat]);
  expect(invoke).toHaveBeenCalledTimes(1);
  await second.refresh();
  const third = await restart();
  await third.start();
  expect(third.getSnapshot().models).toEqual([video]);
  expect(invoke).toHaveBeenCalledTimes(2);
  vi.setSystemTime(new Date(2026, 11, 18, 0, 1));
  const nextDay = await restart();
  expect(nextDay.getSnapshot().models).toEqual([video]);
  await nextDay.start();
  expect(nextDay.getSnapshot().models).toEqual([image]);
  expect(invoke).toHaveBeenCalledTimes(3);
});

it('persists a failed automatic attempt, keeps the prior result and permits manual recovery', async () => {
  vi.mocked(invoke)
    .mockResolvedValueOnce({ models: [chat] })
    .mockRejectedValueOnce(new Error('network unavailable'))
    .mockResolvedValueOnce({ models: [video] });
  await (await restart()).start();
  vi.setSystemTime(new Date(2026, 11, 18, 10));
  await (await restart()).start();
  const store = await restart();
  await store.start();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(store.getSnapshot()).toEqual({
    models: [chat], fetchedAt: firstLaunch.toISOString(), refreshing: false, error: expect.stringContaining('手动刷新'),
  });
  await store.refresh();
  expect(store.getSnapshot()).toMatchObject({ models: [video], error: null });
  await (await restart()).start();
  expect(invoke).toHaveBeenCalledTimes(3);
});

it('rejects a malformed replacement without losing previously cached prices', async () => {
  const store = await restart();
  vi.mocked(invoke).mockResolvedValueOnce({ models: [chat] });
  await store.refresh();
  for (const invalid of [{ modality: 'audio' }, { rates: [{ ...rates[0], price: '-1' }] }, { rates: [{ ...rates[0], unit: '成本' }] }]) {
    vi.mocked(invoke).mockResolvedValueOnce({ models: [{ ...chat, ...invalid }] });
    await store.refresh();
    expect(store.getSnapshot().error).toBeTruthy();
    expect(store.getSnapshot().models).toEqual([chat]);
  }
  await (await restart()).start();
  expect(invoke).toHaveBeenCalledTimes(4);
});

it('keeps the result in memory if WebView storage is disabled', async () => {
  vi.stubGlobal('localStorage', undefined);
  const store = await restart();
  vi.mocked(invoke).mockResolvedValueOnce({ models: [chat] });
  await store.start();
  await store.start();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(store.getSnapshot()).toMatchObject({ models: [chat], error: null });
});
