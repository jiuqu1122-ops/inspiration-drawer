import { describe, expect, it } from 'vitest';
import { directGeneratedImageUrl, pendingChatImageCache, trackChatImageCache } from './generatedImageCache';
import {
  getAutoRecoverableAiImageResultSource,
  getAutoRecoverableAiMediaResultSource,
  getDurableAiMediaSource,
  getStableAiImageResultSource,
  getStableAiVideoResultSource,
} from './aiImageResultRecovery';

describe('AI image result recovery source', () => {
  it('only shares the active download for the matching asset and image, including signed URLs', async () => {
    const source = 'https://api.unmind.art/v1/ai/image-results/chat.png';
    let finish!: (path: string) => void;
    trackChatImageCache('asset', source, new Promise<string>(resolve => { finish = resolve; }));
    const old = pendingChatImageCache('asset', 'https://cos.example/generated-images/chat.png?expired');
    expect(pendingChatImageCache('asset', source + '.other')).toBeUndefined();
    expect(pendingChatImageCache('other', source)).toBeUndefined();
    let fail!: () => void;
    trackChatImageCache('asset', source, new Promise<string>((_, reject) => { fail = () => reject(new Error('offline')); }));
    finish('local.png');
    expect(await old).toBe('local.png');
    const latest = pendingChatImageCache('asset', source);
    fail();
    expect(await latest).toBe('');
    expect(pendingChatImageCache('asset', source)).toBeUndefined();
  });
  it('requests a direct copy of the same image without forwarding expired signatures', () => {
    const expected = 'https://api.unmind.art/v1/ai/image-results/abc.png?delivery=direct';
    expect(directGeneratedImageUrl('https://bucket.cos.ap-singapore.myqcloud.com/generated-images/abc.png?sign=old')).toBe(expected);
    expect(directGeneratedImageUrl('https://api.unmind.art/v1/ai/image-results/abc.png?redirect=0')).toBe(expected);
    expect(directGeneratedImageUrl(expected)).toBe(expected);
    for (const url of ['https://api.unmind.art/v1/ai/video-results/abc.mp4', 'https://example.org/abc.png',
      'https://example.org/generated-images/a%2Fabc.png', 'file:///tmp/abc.png', undefined]) {
      expect(directGeneratedImageUrl(url)).toBe('');
    }
  });
  it('normalizes a wallet result URL and removes stale query parameters', () => {
    expect(getStableAiImageResultSource(
      'https://api.unmind.art/v1/ai/image-results/abc.png?redirect=0',
    )).toBe('https://api.unmind.art/v1/ai/image-results/abc.png');
  });

  it('rebuilds the stable API URL from an expired generated OSS URL', () => {
    expect(getStableAiImageResultSource(
      'https://inspiration-drawer-prod.oss-cn-hongkong.aliyuncs.com/generated-images/abc.png?Expires=1&Signature=expired',
    )).toBe('https://api.unmind.art/v1/ai/image-results/abc.png');
  });

  it('accepts object-store hosts by generated-result path, not bucket identity', () => {
    expect(getStableAiImageResultSource(
      'https://inspirationdrawer-1475663212.cos.ap-singapore.myqcloud.com/generated-images/abc.png?temporary=1',
    )).toBe('https://api.unmind.art/v1/ai/image-results/abc.png');
    expect(getStableAiImageResultSource(
      'https://inspiration-drawer-prod.oss-cn-hongkong.aliyuncs.com/reference-images/abc.png',
    )).toBeNull();
  });

  it('normalizes stable wallet and OSS video result URLs', () => {
    expect(getStableAiVideoResultSource(
      'https://api.unmind.art/v1/ai/video-results/abc.mp4?redirect=0',
    )).toBe('https://api.unmind.art/v1/ai/video-results/abc.mp4');
    expect(getStableAiVideoResultSource(
      'https://inspiration-drawer-prod.oss-cn-hongkong.aliyuncs.com/generated-videos/abc.mp4?Expires=1&Signature=expired',
    )).toBe('https://api.unmind.art/v1/ai/video-results/abc.mp4');
  });

  it('keeps the stable API URL instead of persisting a temporary COS signed URL', () => {
    const stable = 'https://api.unmind.art/v1/ai/image-results/abc.png';
    const signedCos = 'https://inspirationdrawer-1475663212.cos.ap-singapore.myqcloud.com/generated-images/abc.png?q-sign-algorithm=sha1&q-sign-time=temporary';
    expect(getDurableAiMediaSource({
      url: signedCos,
      sourceUrl: stable,
    })).toBe(stable);
  });

  it('only selects completed image outputs whose local cache needs repair', () => {
    const source = 'https://api.unmind.art/v1/ai/image-results/abc.png';
    expect(getAutoRecoverableAiImageResultSource({
      mediaType: 'image',
      status: 'success',
      cacheStatus: 'failed',
      source,
    })).toBe(source);
    expect(getAutoRecoverableAiImageResultSource({
      mediaType: 'image',
      status: 'success',
      cacheStatus: 'pending',
      source,
    })).toBeNull();
    expect(getAutoRecoverableAiImageResultSource({
      mediaType: 'image',
      status: 'success',
      cacheStatus: 'ready',
      path: 'C:\\cache\\abc.png',
      source,
    })).toBeNull();
    expect(getAutoRecoverableAiImageResultSource({
      mediaType: 'video',
      status: 'success',
      cacheStatus: 'failed',
      source,
    })).toBeNull();
  });

  it('selects completed video outputs whose local cache needs repair', () => {
    const source = 'https://api.unmind.art/v1/ai/video-results/abc.mp4';
    expect(getAutoRecoverableAiMediaResultSource({
      mediaType: 'video',
      status: 'success',
      cacheStatus: 'failed',
      source,
    })).toBe(source);
    expect(getAutoRecoverableAiMediaResultSource({
      mediaType: 'video',
      status: 'success',
      cacheStatus: 'pending',
      source,
    })).toBeNull();
  });
});
