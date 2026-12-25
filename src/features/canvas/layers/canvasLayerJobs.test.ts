import { afterEach, expect, it, vi } from 'vitest';
import { scheduleCloudAccountQuotaRefresh } from '../../cloudAccountQuotaRefresh';
import { lookupLayer, submitLayer } from './canvasLayerApi';
import { followLayerJob } from './canvasLayerJobs';
import type { LayerReceipt } from './canvasLayerTypes';

vi.mock('./canvasLayerApi', () => ({ lookupLayer: vi.fn(), submitLayer: vi.fn() }));
vi.mock('../../cloudAccountQuotaRefresh', () => ({ scheduleCloudAccountQuotaRefresh: vi.fn() }));

afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

const receipt: LayerReceipt = {
  status: 'success', chargedCredits: '8', result: {
    operation: 'edit', assets: ['https://example.test/result.png'],
    image: { asset: 0, width: 640, height: 480, alpha: true, transparent: true },
  },
};

it('keeps following a slow split on the same request and stops at the two-hour deadline', async () => {
  vi.useFakeTimers();
  const lookup = vi.mocked(lookupLayer).mockResolvedValue({ status: 'processing' });
  const complete = vi.fn().mockResolvedValue(undefined);
  const pending = vi.fn();
  const requestId = 'canvas-layer-long-split';
  const run = followLayerJob(requestId, undefined, complete, pending);
  await vi.advanceTimersByTimeAsync(110 * 60_000);
  expect(pending).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
  const reads = lookup.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(lookup.mock.calls.length - reads).toBe(6);
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  await run;
  expect(pending).toHaveBeenCalledOnce();
  expect(scheduleCloudAccountQuotaRefresh).not.toHaveBeenCalled();
  expect(submitLayer).not.toHaveBeenCalled();
  lookup.mockResolvedValue(receipt);
  await followLayerJob(requestId, undefined, complete, pending);
  expect(complete).toHaveBeenCalledExactlyOnceWith(receipt);
  expect(scheduleCloudAccountQuotaRefresh).toHaveBeenCalledOnce();
  expect(lookup).toHaveBeenLastCalledWith(requestId);
});

it('automatically applies an edit that becomes available twenty minutes after a single submission', async () => {
  vi.useFakeTimers();
  const readyAt = Date.now() + 20 * 60_000;
  vi.mocked(submitLayer).mockResolvedValue({ status: 'processing' });
  vi.mocked(lookupLayer).mockImplementation(async () => Date.now() >= readyAt ? receipt : { status: 'processing' });
  const complete = vi.fn().mockResolvedValue(undefined);
  const pending = vi.fn();
  const requestId = 'canvas-layer-slow-edit';
  const run = followLayerJob(requestId, async () => ({
    operation: 'edit', clientRequestId: requestId, image: 'image', prompt: 'edit', expectedCredits: '8',
  }), complete, pending);
  await vi.advanceTimersByTimeAsync(20 * 60_000);
  await run;
  expect(complete).toHaveBeenCalledExactlyOnceWith(receipt);
  expect(pending).not.toHaveBeenCalled();
  expect(submitLayer).toHaveBeenCalledOnce();
  expect(scheduleCloudAccountQuotaRefresh).toHaveBeenCalledOnce();
  expect(lookupLayer).toHaveBeenLastCalledWith(requestId);
});

it('reports a cache failure immediately and lets the original request be recovered without submitting again', async () => {
  vi.useFakeTimers();
  vi.mocked(lookupLayer).mockResolvedValue(receipt);
  const complete = vi.fn().mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValueOnce(undefined);
  const pending = vi.fn();
  const requestId = 'canvas-layer-cache-recovery';

  const first = followLayerJob(requestId, undefined, complete, pending);
  await vi.runAllTimersAsync();
  await first;

  expect(scheduleCloudAccountQuotaRefresh).toHaveBeenCalledOnce();
  expect(lookupLayer).toHaveBeenCalledExactlyOnceWith(requestId);
  expect(complete).toHaveBeenCalledExactlyOnceWith(receipt);
  expect(pending).toHaveBeenCalledExactlyOnceWith('结果暂未保存，可重新查询。Failed to fetch');

  await followLayerJob(requestId, undefined, complete, pending);

  expect(lookupLayer).toHaveBeenCalledTimes(2);
  expect(lookupLayer).toHaveBeenLastCalledWith(requestId);
  expect(complete).toHaveBeenCalledTimes(2);
  expect(pending).toHaveBeenCalledTimes(1);
  expect(submitLayer).not.toHaveBeenCalled();
});

it('keeps following an accepted job through transient missing lookups without resubmitting', async () => {
  vi.useFakeTimers();
  const id = 'canvas-layer-accepted';
  vi.mocked(submitLayer).mockResolvedValue({ status: 'processing' });
  const readyAt = Date.now() + 75_000;
  vi.mocked(lookupLayer).mockImplementation(async () => {
    if (Date.now() < readyAt) throw Error('layer_request_not_found');
    return receipt;
  });
  const complete = vi.fn();
  const pending = vi.fn();
  const run = followLayerJob(id, async () => ({
    operation: 'edit', image: 'input', prompt: 'edit', expectedCredits: '8', clientRequestId: id,
  }), complete, pending);
  await vi.advanceTimersByTimeAsync(80_000);
  await run;
  expect(complete).toHaveBeenCalledExactlyOnceWith(receipt);
  expect(submitLayer).toHaveBeenCalledOnce();
  expect(pending).not.toHaveBeenCalled();
});

it('keeps an unconfirmed lookup recoverable instead of treating it as a failed job', async () => {
  vi.useFakeTimers();
  vi.mocked(lookupLayer).mockRejectedValue(Error('layer_request_not_found'));
  const complete = vi.fn();
  const pending = vi.fn();
  const run = followLayerJob('original', undefined, complete, pending);
  await vi.advanceTimersByTimeAsync(65_000);
  await run;
  expect(complete).not.toHaveBeenCalled();
  expect(pending).toHaveBeenCalledWith(expect.stringContaining('查询原请求'));
  vi.mocked(lookupLayer).mockResolvedValue(receipt);
  await followLayerJob('original', undefined, complete, pending);
  expect(complete).toHaveBeenCalledExactlyOnceWith(receipt);
  expect(submitLayer).not.toHaveBeenCalled();
});

it('refreshes the available balance when a failed task releases its reservation', async () => {
  const failed: LayerReceipt = { status: 'failed', message: 'download timeout' };
  vi.mocked(lookupLayer).mockResolvedValue(failed);
  const complete = vi.fn().mockResolvedValue(undefined);
  await followLayerJob('canvas-layer-refunded', undefined, complete, vi.fn());
  expect(complete).toHaveBeenCalledExactlyOnceWith(failed);
  expect(scheduleCloudAccountQuotaRefresh).toHaveBeenCalledOnce();
});
