import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (path: string) => `asset://${path}`, isTauri: () => true }));
import { generateCanvasAiProviderImages } from './canvasAiImage';
import { setChatAccountScope } from './chat/storage/chatAccountScope';

const generate = (canReplayMissingImage?: () => boolean) => generateCanvasAiProviderImages({
  cloudWallet: true, provider: 'new-api', model: 'seedream-5.0-pro', prompt: 'fixture',
  clientRequestId: 'image-failure-fixture', count: 1, canReplayMissingImage,
});
const postCount = () => invoke.mock.calls.filter(call => call[0] === 'generate_cloud_images').length;
const getCount = () => invoke.mock.calls.filter(call => call[0] === 'get_cloud_image_generation_by_request').length;

beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal('window', { setTimeout, clearTimeout }); invoke.mockReset();
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => { setChatAccountScope(null); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Chat tracks a single cloud image request', () => {
  const track = (signal?: AbortSignal) => generateCanvasAiProviderImages({
    cloudWallet: true, provider: 'new-api', model: 'fixture', prompt: 'fixture',
    clientRequestId: 'chat-image-fixture', trackImageReceiptUntil: Date.now() + 150_000, signal,
  });

  it.each(['missing', 'observed', 'offline', 'manual', 'resume offline'])(
    'accepts a late original after %s without a second submission', async scenario => {
      setChatAccountScope('owner');
      const started = Date.now();
      invoke.mockImplementation(async command => {
        if (command === 'generate_cloud_images') throw new Error('cloud_unavailable: connection lost');
        if (Date.now() - started > 110_000) return { status: 'succeeded', images: ['https://fixture.example/original.png'] };
        if (scenario === 'observed' && getCount() === 1) return { status: 'processing', images: [] };
        if (scenario === 'missing' || scenario === 'observed') throw new Error('image_request_not_found: HTTP 404');
        if (scenario === 'offline' || (scenario === 'resume offline' && command === 'recover_cloud_image_generation')) {
          throw new Error('cloud_network_error: connection lost');
        }
        return { status: 'processing', images: [], confirmationRequired: true, recoveryStatus: 'manual_confirmation_required' };
      });
      const result = track();
      await vi.advanceTimersByTimeAsync(160_000);
      await expect(result).resolves.toEqual(['https://fixture.example/original.png']);
      expect(postCount()).toBe(1);
      expect(getCount()).toBeGreaterThan(3);
      for (const [command, args] of invoke.mock.calls.slice(1)) {
        expect(['get_cloud_image_generation_by_request', 'recover_cloud_image_generation']).toContain(command);
        expect(args).toEqual({ clientRequestId: 'chat-image-fixture', expectedAccountKey: 'owner' });
      }
    },
  );

  it('keeps a lost response pending at the task deadline and stops polling', async () => {
    invoke.mockRejectedValue(new Error('cloud_network_error: connection lost'));
    let error: unknown;
    const result = track().catch(reason => { error = reason; });
    await vi.advanceTimersByTimeAsync(149_999);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect((error as Error).message).toContain('IMAGE_TASK_RECOVERY_REQUIRED');
    const count = getCount();
    await vi.advanceTimersByTimeAsync(150_000);
    expect(getCount()).toBe(count);
    expect(postCount()).toBe(1);
  });

  it('does not retry cloud lookups after user cancellation', async () => {
    const controller = new AbortController();
    invoke.mockRejectedValue(new Error('cloud_network_error: connection lost'));
    const result = expect(track(controller.signal)).rejects.toThrow('cancelled');
    await vi.advanceTimersByTimeAsync(1_200);
    controller.abort(new Error('cancelled'));
    await vi.advanceTimersByTimeAsync(150_000);
    await result;
    expect(getCount()).toBe(1);
    expect(postCount()).toBe(1);
  });
});

describe('cloud image terminal failure delivery', () => {
  it('does not start a second recovery window after the server exhausted all channels', async () => {
    invoke.mockRejectedValue('image_channel_failed: Bad Gateway');
    await expect(generate()).rejects.toThrow(/^生成失败$/);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(getCount()).toBe(0);
    expect(postCount()).toBe(1);
  });

  it('resubmits a lost POST only after three missing receipts, using the original account and payload', async () => {
    setChatAccountScope('owner');
    invoke.mockImplementation(async (command, args) => {
      expect(args.expectedAccountKey).toBe('owner');
      if (command === 'generate_cloud_images') {
        if (postCount() === 1) throw new Error('cloud_unavailable: connection lost');
        return { images: ['retried.png'] };
      }
      throw new Error('image_request_not_found: HTTP 404');
    });
    const result = generate();
    await vi.advanceTimersByTimeAsync(6_199);
    expect(postCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual(['retried.png']);
    expect(getCount()).toBe(3);
    const requests = invoke.mock.calls.filter(([command]) => command === 'generate_cloud_images');
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
  });

  it.each(['missing', 'no identity', 'switched', 'accepted', 'observed', 'replaced'])(
    'never loops or replays paid or cross-account requests (%s)', async kind => {
      if (kind !== 'no identity') setChatAccountScope('owner');
      invoke.mockImplementation(async command => {
        if (command === 'generate_cloud_images') {
          throw new Error(kind === 'accepted' ? 'duplicate_request' : 'HTTP 502');
        }
        if (kind === 'switched') setChatAccountScope('other');
        if (kind === 'observed' && getCount() === 1) return { status: 'processing', images: [] };
        throw new Error('image_request_not_found: 没有找到对应的生图任务');
      });
      const result = expect(generate(() => kind !== 'replaced')).rejects.toThrow(/^生成失败$/);
      await vi.advanceTimersByTimeAsync(180_000);
      await result;
      expect(postCount()).toBe(kind === 'missing' ? 2 : 1);
      expect(getCount()).toBe(kind === 'missing' ? 6 : kind === 'observed' ? 4 : 3);
    });

  it('does not replay while a slow POST can still deliver a result', async () => {
    setChatAccountScope('owner');
    invoke.mockImplementation(async command => {
      if (command === 'generate_cloud_images') return new Promise(resolve => setTimeout(() => resolve({ images: ['late.png'] }), 20_000));
      throw new Error('image_request_not_found');
    });
    const result = generate();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(result).resolves.toEqual(['late.png']);
    expect(postCount()).toBe(1);
  });

  it.each(['direct', 'lookup', 'recovery'])('reports a single image settlement on %s even if the POST arrives late', async source => {
    const onImageCharge = vi.fn();
    const receipt = { images: ['https://fixture.example/a.png', 'https://fixture.example/b.png'], chargedCredits: '20.000001' };
    let finish!: () => void;
    invoke.mockImplementation(async command => {
      if (command === 'generate_cloud_images') return source === 'direct' ? receipt : new Promise(resolve => { finish = () => resolve(receipt); });
      if (command === 'get_cloud_image_generation_by_request' && source === 'recovery') {
        return { status: 'processing', images: [], confirmationRequired: true, recoveryStatus: 'manual_confirmation_required' };
      }
      return { ...receipt, status: 'succeeded' };
    });
    const result = generateCanvasAiProviderImages({ cloudWallet: true, provider: 'new-api', model: 'fixture',
      prompt: 'fixture', clientRequestId: 'batch', count: 2, onImageCharge });
    await vi.advanceTimersByTimeAsync(1_200);
    await expect(result).resolves.toEqual(receipt.images);
    expect(onImageCharge).toHaveBeenCalledExactlyOnceWith('batch', '20.000001');
    if (source !== 'direct') finish();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(onImageCharge).toHaveBeenCalledOnce();
    expect(postCount()).toBe(1);
  });
  it.each(['HTTP 408: 请求超时', 'HTTP 409: 该生图请求已经提交过'])('recovers the original receipt after %s', async error => {
    invoke.mockImplementation(async command => {
      if (command === 'generate_cloud_images') throw new Error(error);
      return { status: 'succeeded', images: ['https://fixture.example/original.png'] };
    });
    const result = generate();
    await vi.advanceTimersByTimeAsync(1_200);
    await expect(result).resolves.toEqual(['https://fixture.example/original.png']);
    expect(postCount()).toBe(1);
  });

  it.each(['failed', 'refunded', 'cancelled'])('settles %s from lookup even while the original POST is still pending', async status => {
    invoke.mockImplementation(async command => command === 'generate_cloud_images'
      ? new Promise(() => {}) : { status, images: [], error: { message: '参考图片被渠道安全策略拒绝' } });
    let failure: unknown;
    void generate().catch(error => { failure = error; });
    await vi.advanceTimersByTimeAsync(1_200);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('参考图片被渠道安全策略拒绝');
    await vi.advanceTimersByTimeAsync(180_000);
    expect(postCount()).toBe(1); expect(getCount()).toBe(1);
  });

  it('immediately rejects an explicit upstream 400 URL policy error without recovery delays', async () => {
    invoke.mockRejectedValue(new Error('provider_request_failed: upstream error: 400 message=Image URL is blocked'));
    let failure: unknown; void generate().catch(error => { failure = error; });
    await vi.advanceTimersByTimeAsync(0);
    expect((failure as Error).message).toContain('Image URL is blocked');
    await vi.advanceTimersByTimeAsync(180_000);
    expect(postCount()).toBe(1); expect(getCount()).toBe(0);
  });

  it('does not start another recovery window after a lookup confirms a failed task', async () => {
    invoke.mockImplementation(async command => {
      if (command === 'generate_cloud_images') throw new Error('HTTP 502 gateway failure');
      return { status: 'failed', images: [], error: { message: '渠道拒绝参考图片 URL' } };
    });
    let failure: unknown; void generate().catch(error => { failure = error; });
    await vi.advanceTimersByTimeAsync(1_200);
    expect((failure as Error).message).toContain('渠道拒绝参考图片 URL');
    await vi.advanceTimersByTimeAsync(180_000);
    expect(postCount()).toBe(1); expect(getCount()).toBe(1);
  });

  it('does not poll a generation refused up front by the wallet rate limit', async () => {
    invoke.mockRejectedValue('rate_limit_exceeded: 请求过于频繁，请稍后再试');
    await expect(generate()).rejects.toThrow('rate_limit_exceeded');
    await vi.advanceTimersByTimeAsync(180_000);
    expect(postCount()).toBe(1);
    expect(getCount()).toBe(0);
  });

  it.each([['rate_limit_exceeded: 请求过于频繁，请稍后再试', 60_000], ['cloud_unavailable: 连接中断', 8_000]] as const)(
    'backs off after %s when resuming the original task', async (error, delay) => {
      let attempts = 0;
      invoke.mockImplementation(async (command, args) => {
        if (command === 'generate_cloud_images') throw new Error('IMAGE_TASK_RECOVERY_REQUIRED');
        expect(args.clientRequestId).toBe('image-failure-fixture');
        if (command === 'recover_cloud_image_generation') {
          if (++attempts === 1) throw new Error(error);
          return { status: 'succeeded', images: ['https://fixture.example/resumed.png'] };
        }
        return { status: 'processing', confirmationRequired: true, recoveryStatus: 'manual_confirmation_required' };
      });
      const result = generate();
      await vi.advanceTimersByTimeAsync(1_200 + delay - 1);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toEqual(['https://fixture.example/resumed.png']);
      expect(postCount()).toBe(1);
      expect(getCount()).toBe(2);
      expect(attempts).toBe(2);
    });

  it('keeps manual confirmation bounded when the original submission never answers', async () => {
    invoke.mockImplementation(async command => command === 'generate_cloud_images'
      ? new Promise(() => {}) : { status: 'processing', images: [], confirmationRequired: true, recoveryStatus: 'manual_confirmation_required' });
    let failure: unknown; void generate().catch(error => { failure = error; });
    await vi.advanceTimersByTimeAsync(1_200);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(180_000);
    expect((failure as Error).message).toContain('IMAGE_TASK_RECOVERY_REQUIRED');
    expect(postCount()).toBe(1);
    expect(invoke.mock.calls.filter(([name]) => name === 'recover_cloud_image_generation')).toHaveLength(1);
  });

  it('stops immediately on an explicitly unrecoverable receipt once the original POST has ended', async () => {
    invoke.mockImplementation(async command => {
      if (command === 'get_cloud_image_generation_by_request') {
        return { status: 'processing', confirmationRequired: true, recoveryStatus: 'manual_confirmation_required' };
      }
      throw new Error('IMAGE_TASK_RECOVERY_REQUIRED: 原任务回执不完整');
    });
    const failure = expect(generate()).rejects.toThrow(/^生成失败$/);
    await vi.advanceTimersByTimeAsync(1_200);
    await failure;
    expect(postCount()).toBe(1);
    expect(getCount()).toBe(1);
  });

  it('automatically resumes the original accepted provider task without another generation', async () => {
    invoke.mockImplementation(async (command, args) => {
      if (command === 'generate_cloud_images') return new Promise(() => {});
      expect(args).toEqual({ clientRequestId: 'image-failure-fixture' });
      if (command === 'recover_cloud_image_generation') return { status: 'succeeded', images: ['https://fixture.example/resumed.png'] };
      return { status: 'processing', images: [], confirmationRequired: true, recoveryStatus: 'manual_confirmation_required' };
    });
    const result = generate();
    await vi.advanceTimersByTimeAsync(1_200);
    await expect(result).resolves.toEqual(['https://fixture.example/resumed.png']);
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      'generate_cloud_images', 'get_cloud_image_generation_by_request', 'recover_cloud_image_generation',
    ]);
  });

  it('recovers usable results and stops polling when a pending POST has already delivered through lookup', async () => {
    invoke.mockImplementation(async command => {
      if (command === 'generate_cloud_images') return new Promise(() => {});
      return getCount() === 1 ? { status: 'processing', images: [] } : { status: 'succeeded', images: ['https://fixture.example/result.png'] };
    });
    const result = generate(); await vi.advanceTimersByTimeAsync(3_700);
    await expect(result).resolves.toEqual(['https://fixture.example/result.png']);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(postCount()).toBe(1); expect(getCount()).toBe(2);
  });

  it('retains usable partial images from a failed task', async () => {
    invoke.mockImplementation(async command => command === 'generate_cloud_images'
      ? new Promise(() => {}) : { status: 'failed', images: ['https://fixture.example/partial.png'] });
    const result = generate(); await vi.advanceTimersByTimeAsync(1_200);
    await expect(result).resolves.toEqual(['https://fixture.example/partial.png']);
    expect(postCount()).toBe(1);
  });

  it.each(['empty', 'pending'])('delivers a late image from the same job after a %s POST', async outcome => {
    const started = Date.now();
    invoke.mockImplementation(async (command, args) => {
      if (command === 'generate_cloud_images') {
        return outcome === 'empty' ? { images: [] } : new Promise(() => {});
      }
      expect(args.clientRequestId).toBe('image-failure-fixture');
      return Date.now() - started >= 115_000
        ? { status: 'succeeded', images: ['https://fixture.example/late.png'] }
        : { status: 'processing', images: [] };
    });
    const result = generate();
    await vi.advanceTimersByTimeAsync(125_000);
    await expect(result).resolves.toEqual(['https://fixture.example/late.png']);
    expect(postCount()).toBe(1);
  });

  it('preserves late 504 read-side recovery after the first window expires', async () => {
    invoke.mockImplementation(async command => {
      if (command === 'generate_cloud_images') return new Promise((_, reject) => setTimeout(() => reject(new Error('HTTP 504 gateway timeout')), 120_000));
      return Date.now() >= started + 120_000
        ? { status: 'succeeded', images: ['https://fixture.example/recovered.png'] } : { status: 'processing', images: [] };
    });
    const started = Date.now(); const result = generate();
    await vi.advanceTimersByTimeAsync(123_000);
    await expect(result).resolves.toEqual(['https://fixture.example/recovered.png']);
    expect(postCount()).toBe(1);
  });
});
