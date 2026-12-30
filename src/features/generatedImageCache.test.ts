import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getGeneratedImageCacheSource,
  isLocalGeneratedImageSource,
  shouldCacheGeneratedImageAgain,
  startChatImageDownload,
  subscribeToChatImageTransfer,
  trackChatImageCache,
} from './generatedImageCache';

describe('shared original download', () => {
  const url = 'https://api.unmind.art/v1/ai/image-results/example.png';
  afterEach(() => { vi.useRealTimers(); });

  it('keeps a single active transfer through failed, empty and successful attempts', async () => {
    vi.useFakeTimers();
    const receive = vi.fn();
    const off = subscribeToChatImageTransfer('retry', url, receive);
    const get = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce('D:/cached.png');
    const first = startChatImageDownload('retry', url, get, Promise.resolve(''));
    const second = startChatImageDownload('retry', url, get);
    await vi.advanceTimersByTimeAsync(2500);
    expect(receive).toHaveBeenLastCalledWith('downloading');
    expect(get).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    expect(await Promise.all([first, second])).toEqual(['D:/cached.png', 'D:/cached.png']);
    expect(get).toHaveBeenCalledTimes(2);
    expect(receive.mock.calls).toEqual([[undefined], ['downloading'], [{ path: 'D:/cached.png' }]]);
    off();
  });

  it('retires the old download when the image is replaced during backoff', async () => {
    vi.useFakeTimers();
    const get = vi.fn();
    const old = startChatImageDownload('reused', url, get, Promise.reject(new Error('offline')));
    trackChatImageCache('reused', url.replace('example', 'new'), Promise.resolve('D:/new.png'));
    await vi.runAllTimersAsync();
    expect(await old).toBe('');
    expect(get).not.toHaveBeenCalled();
  });
});

describe('generated image cache planning', () => {
  it('does not cache an image twice when a durable local path already exists', () => {
    const item = {
      path: 'C:\\cache\\task-123.png',
      url: 'http://asset.localhost/C%3A/cache/task-123.png',
      sourceUrl: 'https://example.com/temporary-result.png',
    };

    expect(getGeneratedImageCacheSource(item)).toBe('https://example.com/temporary-result.png');
    expect(shouldCacheGeneratedImageAgain(item)).toBe(false);
  });

  it('recognizes Tauri asset URLs and local file paths', () => {
    expect(isLocalGeneratedImageSource('http://asset.localhost/C%3A/cache/result.png')).toBe(true);
    expect(isLocalGeneratedImageSource('asset://localhost/C%3A/cache/result.png')).toBe(true);
    expect(isLocalGeneratedImageSource('C:\\cache\\result.png')).toBe(true);
    expect(shouldCacheGeneratedImageAgain({ url: 'asset://localhost/result.png' })).toBe(false);
  });

  it('still caches actual remote and embedded generated images', () => {
    expect(shouldCacheGeneratedImageAgain({ url: 'https://example.com/result.png' })).toBe(true);
    expect(shouldCacheGeneratedImageAgain({ url: 'data:image/png;base64,AAAA' })).toBe(true);
  });
});
