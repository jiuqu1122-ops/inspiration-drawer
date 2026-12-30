import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { canvasImageOutputPlan } from './canvasImageOutputPlan';
import { canvasImageNeedsRecovery, recoverCanvasImageOutputs } from './canvasImageRecovery';
import { getCanvasAiTimedOutRecoveryCandidates } from './canvasAiTimedOutRecovery';
import type { CanvasImageItem } from './canvasModel';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => `asset://${path}` }));
beforeEach(() => { vi.mocked(invoke).mockReset(); });
const target: CanvasImageItem = { id: 'node', x: 0, y: 0, width: 600, height: 500,
  item: { id: 'asset', type: 'text', content: 'Prompt', createdAt: 0 },
  ai: { type: 'image-generator', count: 1, status: 'recovery', imageClientRequestId: 'original-receipt',
    outputs: [{ id: 'draft', clientRequestId: 'original-receipt', status: 'recovery' }] } };
const options = () => ({ updateAi: vi.fn(), showToast: vi.fn(), refreshCloudAccount: vi.fn(async () => undefined),
  addGeneratedImagesToDrawer: vi.fn(), cacheCanvasGeneratedImageSource: vi.fn(async () => ({ path: 'cached.png' })) });

it('shows four output slots for one configured multiasset job and leaves ordinary counts unchanged', () => {
  expect(canvasImageOutputPlan({ count: 1 }, { maxOutputs: 4, maxOutputImages: 4, outputMode: 'multiple_assets' })).toEqual({ requestCount: 1, outputCount: 4 });
  expect(canvasImageOutputPlan({ count: 2 }, { maxOutputs: 4, maxOutputImages: 4, outputMode: 'single_asset' })).toEqual({ requestCount: 2, outputCount: 2 });
});
it('recovers a legacy confirmation error while ordinary provider failures still permit generation', () => {
  expect(canvasImageNeedsRecovery({ type: 'image-generator', status: 'error', error: 'IMAGE_TASK_RECOVERY_REQUIRED: pending' })).toBe(true);
  expect(canvasImageNeedsRecovery({ type: 'image-generator', status: 'error', error: 'HTTP 400' })).toBe(false);
  expect(canvasImageNeedsRecovery({ type: 'image-generator', status: 'error', error: 'IMAGE_TASK_RECOVERY_REQUIRED',
    outputs: [{ id: 'a', clientRequestId: 'job-a' }, { id: 'b', clientRequestId: 'job-b' }] })).toBe(false);
});
it('restores all four images with only the original ID, never invoking generation', async () => {
  const images = Array.from({ length: 4 }, (_, index) => `https://cdn.example/image-${index}.png`);
  vi.mocked(invoke).mockResolvedValue({ status: 'succeeded', images, chargedCredits: '20' });
  const opts = options();
  const outputs = await recoverCanvasImageOutputs(target, opts);
  expect(outputs.map(output => output.url)).toEqual(images);
  expect(invoke).toHaveBeenCalledExactlyOnceWith('recover_cloud_image_generation', { clientRequestId: 'original-receipt' });
  expect(opts.updateAi).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'success', imageExpectedOutputCount: 4 }));
  expect(opts.addGeneratedImagesToDrawer.mock.calls[0]?.[0]).toHaveLength(4);
});
it.each(['same', 'reordered', 'partial'] as const)('keeps existing shared-receipt files if the server reply is %s', async mode => {
  const node = structuredClone(target);
  const first = 'https://cdn.example/first.png';
  const second = 'https://cdn.example/second.png';
  const saved = { id: 'saved', status: 'success' as const, clientRequestId: 'original-receipt',
    path: 'saved.png', thumbnail: 'preview', sourceUrl: first, cacheStatus: 'ready' as const };
  node.ai!.imageOutputMode = 'multiple_assets';
  node.ai!.outputs = [saved, ...node.ai!.outputs!];
  const images = mode === 'same' ? [first, second] : mode === 'reordered' ? [second, first] : [second];
  vi.mocked(invoke).mockResolvedValue({ status: mode === 'partial' ? 'failed' : 'succeeded', images });
  const opts = { ...options(), requireLocalImageOutputs: true };
  const outputs = await recoverCanvasImageOutputs(node, opts);
  expect(outputs).toMatchObject([saved, { id: 'draft', sourceUrl: second, path: 'cached.png' }]);
  expect(opts.cacheCanvasGeneratedImageSource).toHaveBeenCalledExactlyOnceWith(second, 'original-receipt_2', { throwOnFailure: true });
  expect(opts.addGeneratedImagesToDrawer.mock.calls[0][0].map((item: { id: string }) => item.id)).toEqual(['draft']);
  expect(invoke).toHaveBeenCalledExactlyOnceWith('recover_cloud_image_generation', { clientRequestId: 'original-receipt' });
});

it('keeps a legacy path saved during a shared lookup without attaching the remote URL to it', async () => {
  const node = structuredClone(target);
  node.ai!.outputs!.push({ id: 'last', status: 'recovery', clientRequestId: 'original-receipt' });
  const latest = structuredClone(node);
  const opts = { ...options(), getLatestTarget: () => latest };
  vi.mocked(invoke).mockResolvedValue({ status: 'succeeded', images: ['https://cdn.example/a.png', 'https://cdn.example/b.png'] });
  const pending = recoverCanvasImageOutputs(node, opts);
  const saved = { ...latest.ai!.outputs![1], status: 'success' as const, path: 'already-saved.png' };
  latest.ai!.outputs![1] = saved;
  const outputs = await pending;
  expect(outputs).toHaveLength(2);
  expect(outputs[0]).toMatchObject({ id: 'draft', sourceUrl: 'https://cdn.example/a.png' });
  expect(outputs[1]).toEqual(saved);
  expect(opts.addGeneratedImagesToDrawer.mock.calls[0][0]).toHaveLength(1);
});

it.each(['image_request_not_found: 找不到原任务', 'IMAGE_TASK_RECOVERY_REQUIRED: 原任务回执或原始价格不完整，需要管理员核对', 'image_channel_failed'])(
  'exits recovery on a permanent failure without sending another paid request (%s)', async message => {
    vi.mocked(invoke).mockRejectedValue(message);
    const opts = options();
    await recoverCanvasImageOutputs(target, opts);
    const last = opts.updateAi.mock.lastCall?.[0];
    expect(last.status).toBe('error');
    expect(last.error).toBe('生成失败');
    expect(last.outputs[0].status).toBe('error');
    expect(canvasImageNeedsRecovery({ ...target.ai, ...last })).toBe(false);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('recover_cloud_image_generation', { clientRequestId: 'original-receipt' });
  });
it('preserves images delivered with a partial failure', async () => {
  vi.mocked(invoke).mockResolvedValue({ status: 'failed', images: ['https://cdn.example/partial.png'] });
  const outputs = await recoverCanvasImageOutputs(target, options());
  expect(outputs[0].url).toBe('https://cdn.example/partial.png');
});
it('retains the ID and recovery state if the original task still cannot be read', async () => {
  vi.mocked(invoke).mockRejectedValue(new Error('IMAGE_TASK_RECOVERY_REQUIRED: unavailable'));
  const opts = options();
  expect(await recoverCanvasImageOutputs(target, opts)).toEqual([]);
  expect(opts.updateAi).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'recovery', outputs: target.ai?.outputs }));
  expect(opts.addGeneratedImagesToDrawer).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('does not replace a newer generation when an older recovery finishes late', async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(invoke).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  let latest = structuredClone(target);
  const opts = { ...options(), getLatestTarget: () => latest };
  const pending = recoverCanvasImageOutputs(target, opts);
  latest = { ...latest, ai: { ...latest.ai!, imageClientRequestId: 'new-request', status: 'working',
    outputs: [{ id: 'new-output', clientRequestId: 'new-request', status: 'working' }] } };
  finish({ status: 'succeeded', images: ['https://cdn.example/old.png'] });
  expect(await pending).toEqual([]);
  expect(opts.updateAi).toHaveBeenCalledTimes(1);
  expect(opts.addGeneratedImagesToDrawer).not.toHaveBeenCalled();
});

it('merges independent replies with live output data and only resumes the request that is still pending', async () => {
  const node = structuredClone(target);
  node.ai = { ...node.ai!, credentialSource: 'wallet', outputs: [
    { id: 'a', clientRequestId: 'done', status: 'success', url: 'https://cdn.example/first.png' },
    { id: 'b', clientRequestId: 'failed', status: 'recovery' },
    { id: 'c', clientRequestId: 'latest', status: 'recovery' },
    { id: 'd', clientRequestId: 'unknown', status: 'recovery' },
  ] };
  let latest = structuredClone(node);
  const opts = { ...options(), getLatestTarget: () => latest,
    updateAi: vi.fn(patch => { latest = { ...latest, ai: { ...latest.ai!, ...patch } }; }) };
  vi.mocked(invoke).mockResolvedValueOnce({ status: 'refunded', images: [] })
    .mockResolvedValueOnce({ status: 'succeeded', images: ['https://cdn.example/stale.png'] })
    .mockRejectedValueOnce('cloud_account_changed');
  const pending = recoverCanvasImageOutputs(node, opts);
  latest.ai!.outputs![0].path = 'saved.png';
  latest.ai!.outputs![2] = { ...latest.ai!.outputs![2], status: 'success', path: 'recovered.png' };
  await pending;
  expect(latest.ai?.status).toBe('recovery');
  expect(latest.ai!.outputs!).toMatchObject([
    { status: 'success', path: 'saved.png' }, { status: 'error', imageRecoveryClosed: 'failed' },
    { status: 'success', path: 'recovered.png' }, { status: 'recovery', clientRequestId: 'unknown' },
  ]);
  expect(opts.addGeneratedImagesToDrawer).not.toHaveBeenCalled();
  expect(getCanvasAiTimedOutRecoveryCandidates([latest]).map(entry => entry.clientRequestId)).toEqual(['unknown']);
  vi.mocked(invoke).mockResolvedValueOnce({ status: 'succeeded', images: ['https://cdn.example/fourth.png'] });
  await recoverCanvasImageOutputs(latest, opts);
  expect(latest.ai?.status).toBe('error');
  expect(latest.ai!.outputs![3].url).toBe('https://cdn.example/fourth.png');
  expect(getCanvasAiTimedOutRecoveryCandidates([latest])).toEqual([]);
  expect(vi.mocked(invoke).mock.calls).toEqual(['failed', 'latest', 'unknown', 'unknown'].map(clientRequestId =>
    ['recover_cloud_image_generation', { clientRequestId }]));
});

it('ignores a late independent answer after the node has been replaced', async () => {
  const node = structuredClone(target);
  node.ai!.outputs = [{ id: 'a', status: 'success', clientRequestId: 'paid-a', path: 'a.png' },
    { id: 'b', status: 'recovery', clientRequestId: 'paid-b' }];
  let finish!: (result: unknown) => void;
  vi.mocked(invoke).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const latest = structuredClone(node);
  const opts = { ...options(), getLatestTarget: () => latest };
  const pending = recoverCanvasImageOutputs(node, opts);
  latest.ai!.imageClientRequestId = 'other-batch';
  finish({ status: 'succeeded', images: ['https://cdn.example/late.png'] });
  expect(await pending).toEqual([]);
  expect(opts.updateAi).not.toHaveBeenCalled();
  expect(opts.addGeneratedImagesToDrawer).not.toHaveBeenCalled();
  expect(opts.showToast).not.toHaveBeenCalled();
});

it('does not restore an older error after another generation starts', async () => {
  let reject!: (reason: Error) => void;
  vi.mocked(invoke).mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
  let latest = structuredClone(target);
  const opts = { ...options(), getLatestTarget: () => latest };
  const pending = recoverCanvasImageOutputs(target, opts);
  latest = { ...latest, ai: { ...latest.ai!, imageClientRequestId: 'new-request', status: 'working' } };
  reject(new Error('old recovery failed'));
  expect(await pending).toEqual([]);
  expect(opts.updateAi).toHaveBeenCalledTimes(1);
  expect(opts.showToast).not.toHaveBeenCalled();
});

it('checks the request again after downloading recovered images locally', async () => {
  vi.mocked(invoke).mockResolvedValue({ status: 'succeeded', images: ['https://cdn.example/old.png'] });
  let finish!: (value: { path: string }) => void;
  let latest = structuredClone(target);
  const opts = { ...options(), requireLocalImageOutputs: true, getLatestTarget: () => latest,
    cacheCanvasGeneratedImageSource: vi.fn(() => new Promise<{ path: string }>(resolve => { finish = resolve; })) };
  const pending = recoverCanvasImageOutputs(target, opts);
  await Promise.resolve();
  expect(opts.cacheCanvasGeneratedImageSource).toHaveBeenCalledOnce();
  latest = { ...latest, ai: { ...latest.ai!, imageClientRequestId: 'new-request', status: 'working' } };
  finish({ path: 'old.png' });
  expect(await pending).toEqual([]);
  expect(opts.updateAi).toHaveBeenCalledTimes(2);
  expect(opts.updateAi.mock.lastCall?.[0].outputs[0]).toMatchObject({
    sourceUrl: 'https://cdn.example/old.png', workflowDownloadPending: true, clientRequestId: 'original-receipt',
  });
  expect(opts.addGeneratedImagesToDrawer).not.toHaveBeenCalled();
});

it.each([false, true])('keeps the original source if a recovered workflow image cannot be saved (independent: %s)', async independent => {
  const node = structuredClone(target);
  if (independent) {
    node.ai!.outputs = [
      { id: 'done', status: 'success', clientRequestId: 'job-a', path: 'original.png' },
      { id: 'waiting', status: 'recovery', clientRequestId: 'job-b' },
    ];
  }
  const source = 'https://api.unmind.art/v1/ai/image-results/recovered.png';
  const clientRequestId = independent ? 'job-b' : 'original-receipt';
  vi.mocked(invoke).mockResolvedValue({ status: 'succeeded', images: [source] });
  const opts = { ...options(), requireLocalImageOutputs: true, getLatestTarget: () => node,
    updateAi: vi.fn(patch => Object.assign(node.ai!, patch)),
    cacheCanvasGeneratedImageSource: vi.fn(async () => { throw new Error('no space'); }) };
  expect(await recoverCanvasImageOutputs(node, opts)).toEqual([]);
  const index = independent ? 1 : 0;
  expect(opts.updateAi.mock.calls.find(([patch]) => patch.outputs)?.[0].outputs[index]).toMatchObject({
    sourceUrl: source, clientRequestId, workflowDownloadPending: true, cacheStatus: 'pending',
  });
  expect(node.ai!.outputs![index]).toMatchObject({ sourceUrl: source, clientRequestId,
    status: 'success', cacheStatus: 'failed', workflowDownloadPending: true });
  expect(node.ai!.status).toBe('error');
  expect(canvasImageNeedsRecovery(node.ai)).toBe(false);
  expect(invoke).toHaveBeenCalledExactlyOnceWith('recover_cloud_image_generation', { clientRequestId });
  expect(opts.addGeneratedImagesToDrawer).not.toHaveBeenCalled();
});
