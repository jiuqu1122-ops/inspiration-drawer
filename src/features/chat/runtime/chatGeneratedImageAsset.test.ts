import { afterEach, expect, it, vi } from 'vitest';
import { getAssetById } from '../../../services/assetsApi';
import { notifyCachedChatImage, trackChatImageCache } from '../../generatedImageCache';
import { resolveChatImageReceipt } from './chatGeneratedImageAsset';

vi.mock('../../../services/assetsApi', () => ({ getAssetById: vi.fn(async () => null) }));
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

const image = (id: string) => ({
  id, assetId: id, type: 'image', url: 'https://api.unmind.art/v1/ai/image-results/' + id,
});
const controller = () => new AbortController();

it('waits concurrently for the existing batch downloads, preserving failed and local entries', async () => {
  vi.useFakeTimers();
  const [a, b, c] = ['a', 'b', 'c'].map(image);
  const local = { ...image('d'), path: 'D:/result.png' };
  const video = { ...image('e'), type: 'video' };
  const batch = { results: [{ media: [a] }, { media: [b, c, local, video] }] };
  for (const item of [a, b, c]) trackChatImageCache(item.id, item.url,
    new Promise(resolve => setTimeout(() => resolve(item === c ? '' : 'D:/' + item.id + '.png'), 20_000)));
  const result = resolveChatImageReceipt(batch, controller().signal);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await result).toEqual({ results: [
    { media: [{ ...a, path: 'D:/a.png' }] }, { media: [{ ...b, path: 'D:/b.png' }, c, local, video] },
  ] });
  expect(a).not.toHaveProperty('path');
  expect(getAssetById).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['failure', 'timeout', 'abort'])('releases the wait on %s and preserves the paid receipt', async scenario => {
  vi.useFakeTimers();
  const item = image(scenario);
  let resolve!: (path: string) => void;
  trackChatImageCache(item.id, item.url, new Promise(done => { resolve = done; }));
  const signal = controller();
  const receipt = { outputs: [item] };
  const result = resolveChatImageReceipt(receipt, signal.signal);
  if (scenario === 'failure') resolve('');
  if (scenario === 'timeout') await vi.advanceTimersByTimeAsync(30_000);
  if (scenario === 'abort') signal.abort();
  expect(await result).toEqual(receipt);
  expect(vi.getTimerCount()).toBe(0);
  resolve('D:/late.png');
});

it('waits for just the selected original beyond the optional download window, without restarting it', async () => {
  vi.useFakeTimers();
  const first = image('wanted'), other = image('other');
  let finish!: (path: string) => void;
  trackChatImageCache(first.id, first.url, new Promise(done => { finish = done; }));
  const receipt = { results: [{ media: [first, other] }] };
  const signal = controller().signal;
  const initial = resolveChatImageReceipt(receipt, signal);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(await initial).toEqual(receipt);
  vi.clearAllMocks();
  const result = resolveChatImageReceipt(receipt, signal, first.id);
  await vi.advanceTimersByTimeAsync(31_000);
  finish('C:/cache/wanted.png');
  expect(await result).toEqual({ results: [{ media: [{ ...first, path: 'C:/cache/wanted.png' }, other] }] });
  expect(getAssetById).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores unrelated, stale and thumbnail-only cache events, then accepts the matching stored result', async () => {
  vi.useFakeTimers();
  const item = image('late');
  const asset = { ...item, type: 'image' as const, content: '', createdAt: 0, thumbnail: 'D:/thumb.jpg' };
  const result = resolveChatImageReceipt({ media: [item] }, controller().signal);
  notifyCachedChatImage({ ...asset, id: 'unrelated', path: 'D:/wrong.png' });
  notifyCachedChatImage({ ...asset, sourceUrl: image('different').url, path: 'D:/stale.png' });
  notifyCachedChatImage(asset);
  notifyCachedChatImage({ ...asset, path: 'D:/final.png' });
  expect(await result).toEqual({ media: [{ ...item, path: 'D:/final.png' }] });
  expect(getAssetById).toHaveBeenCalledExactlyOnceWith(item.assetId);
  expect(vi.getTimerCount()).toBe(0);
});
