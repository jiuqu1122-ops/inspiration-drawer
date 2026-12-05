import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  executeHeadlessRhinoTool, prepareBackgroundRhinoTurn, RHINO_HEADLESS_BUILD_TOOL, verifyHeadlessReviewRevision,
} from './rhinoHeadless';
import { RHINO_REFERENCE_REVIEW_TOOL } from './rhinoProtocol';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const first = 'plugin:9:' + 'a'.repeat(64);
const changed = 'plugin:9:' + 'b'.repeat(64);
const releases: Array<() => void> = [];
async function open(id = 'qa') {
  rpc.mockResolvedValueOnce({ objects: [] });
  const turn = await prepareBackgroundRhinoTurn(id, 'canvas');
  releases.push(turn.release);
  return turn;
}
function capture(id = 'qa') {
  return executeHeadlessRhinoTool(id, 'canvas', RHINO_REFERENCE_REVIEW_TOOL, {}) as Promise<{headlessPreviewId: string}>;
}
function image(revision = first) {
  return { data: 'cG5n', headlessRevision: revision };
}
beforeEach(() => { rpc.mockReset(); });
afterEach(() => { while (releases.length) releases.pop()!(); });

it('rechecks the delivered capture against the same native workspace and rejects same-ID geometry drift', async () => {
  await open();
  rpc.mockResolvedValueOnce(image());
  const old = await capture();
  rpc.mockResolvedValueOnce({ headlessRevision: first });
  await verifyHeadlessReviewRevision('qa', old);
  expect(rpc.mock.calls[2]).toEqual(['rhino_headless_mcp_call', { ...rpc.mock.calls[1][1], tool: 'revision' }]);
  rpc.mockResolvedValueOnce({ headlessRevision: changed });
  await expect(verifyHeadlessReviewRevision('qa', old)).rejects.toThrow('重新获取四视图');
  rpc.mockResolvedValueOnce(image(changed));
  const fresh = await capture();
  await expect(verifyHeadlessReviewRevision('qa', old)).rejects.toThrow('已变化');
  rpc.mockResolvedValueOnce({ headlessRevision: changed });
  await verifyHeadlessReviewRevision('qa', fresh);
});

it('scopes captures to a single target and leaves interactive review outside headless alone', async () => {
  await verifyHeadlessReviewRevision('interactive', { source: 'rhino', documentId: 19 });
  expect(rpc).not.toHaveBeenCalled();
  const a = await open();
  rpc.mockResolvedValueOnce(image());
  const receipt = await capture();
  await open('other');
  await expect(verifyHeadlessReviewRevision('other', receipt)).rejects.toThrow('已变化');
  const count = rpc.mock.calls.length;
  a.release();
  await expect(verifyHeadlessReviewRevision('qa', receipt)).rejects.toThrow('已变化');
  expect(rpc).toHaveBeenCalledTimes(count);
});

it('refuses an unstamped result, an invalid image, or a checkpoint read error', async () => {
  await open();
  rpc.mockResolvedValueOnce({ data: 'cG5n' });
  await expect(capture()).rejects.toThrow('缺少工作件修订');
  rpc.mockResolvedValueOnce({ ...image(), data: '' });
  await expect(capture()).rejects.toThrow('未返回有效');
  await expect(verifyHeadlessReviewRevision('qa', { documentId: 0 })).rejects.toThrow('已变化');
  rpc.mockResolvedValueOnce(image());
  const receipt = await capture();
  rpc.mockRejectedValueOnce('当前工作件无法读取');
  await expect(verifyHeadlessReviewRevision('qa', receipt)).rejects.toThrow('无法读取');
});

it('invalidates a prior capture at native write dispatch, even when completion is uncertain', async () => {
  await open();
  rpc.mockResolvedValueOnce(image());
  const receipt = await capture();
  rpc.mockRejectedValueOnce(new Error('native timeout'));
  await expect(executeHeadlessRhinoTool('qa', 'canvas', RHINO_HEADLESS_BUILD_TOOL, { operation: 'move' })).rejects.toThrow('timeout');
  await expect(verifyHeadlessReviewRevision('qa', receipt)).rejects.toThrow('已变化');
  expect(rpc.mock.calls).toHaveLength(3);
  expect(rpc.mock.calls[2][1]).toMatchObject({ tool: 'build' });
});

it('keeps only the newest capture when previews overlap and refuses native cancelled receipts', async () => {
  await open();
  let done!: (v: unknown) => void;
  rpc.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
  const older = capture();
  rpc.mockResolvedValueOnce(image());
  const newer = await capture();
  done(image());
  await expect(older).rejects.toThrow('已变化');
  rpc.mockResolvedValueOnce({ headlessRevision: first, cancelled: true });
  await expect(verifyHeadlessReviewRevision('qa', newer)).rejects.toThrow('已变化');
  rpc.mockResolvedValueOnce({ ...image(), reusedCompletedReceipt: true });
  await expect(capture()).rejects.toThrow('已变化');
});

it('rechecks the active capture after awaiting a revision and discards cancelled results', async () => {
  await open();
  rpc.mockResolvedValueOnce(image());
  const receipt = await capture();
  let done!: (v: unknown) => void;
  rpc.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
  const oldCheck = verifyHeadlessReviewRevision('qa', receipt);
  rpc.mockResolvedValueOnce(image());
  const fresh = await capture();
  done({ headlessRevision: first });
  await expect(oldCheck).rejects.toThrow('已变化');
  const controller = new AbortController();
  rpc.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
  const cancelled = verifyHeadlessReviewRevision('qa', fresh, controller.signal);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  done({ headlessRevision: changed });
  rpc.mockResolvedValueOnce({ headlessRevision: first });
  await verifyHeadlessReviewRevision('qa', fresh);
});

it('keeps a completed earlier capture eligible when a later capture has the same native geometry hash', async () => {
  await open();
  rpc.mockResolvedValueOnce(image());
  const reviewed = await capture();
  rpc.mockResolvedValueOnce(image());
  await capture();
  rpc.mockResolvedValueOnce({headlessRevision:first});
  await verifyHeadlessReviewRevision('qa',reviewed);
  rpc.mockResolvedValueOnce({headlessRevision:changed});
  await expect(verifyHeadlessReviewRevision('qa',reviewed)).rejects.toThrow();
});

it('rejects intersecting preservation and cutter IDs before the native build',async () => {
  await open();
  const id='cc000000-0000-4000-8000-000000000001';
  await expect(executeHeadlessRhinoTool('qa','canvas',RHINO_HEADLESS_BUILD_TOOL,{operation:'difference',ids:[id],preserveIds:[id.toUpperCase()]}))
    .rejects.toMatchObject({dispatched:false,reason:'conflicting_preserve_ids'});
  expect(rpc).toHaveBeenCalledTimes(1);
});
