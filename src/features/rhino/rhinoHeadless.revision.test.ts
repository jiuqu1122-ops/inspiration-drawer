import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { executeHeadlessRhinoTool, prepareBackgroundRhinoTurn, RHINO_HEADLESS_BUILD_TOOL, RHINO_HEADLESS_INSPECT_TOOL } from './rhinoHeadless';
import { RHINO_REFERENCE_REVIEW_TOOL } from './rhinoProtocol';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const storage = new Map<string, string>();
const part = { id: 'bb000000-0000-4000-8000-000000000001', valid: true, geometryType: 'Brep' };
const releases: Array<() => void> = [];
async function prepare(session = 'chat-a', canvas = 'canvas-a', objects: unknown = [part], explicit = false) {
  rpc.mockResolvedValueOnce({ objects });
  const target = await prepareBackgroundRhinoTurn(session, canvas, 9, '按本轮参考图核对外形', explicit);
  releases.push(target.release);
  return target;
}
beforeEach(() => {
  rpc.mockReset(); storage.clear();
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) });
});
afterEach(() => { while (releases.length) releases.pop()!(); vi.unstubAllGlobals(); });

it('restores only a previously bound workspace with a valid native inventory, independently of continuation wording', async () => {
  const original = await prepare();
  expect(original.hasExistingRevision).toBe(false);
  original.release();
  const resumed = await prepare();
  expect(resumed.hasExistingRevision).toBe(true);
  const [opened, reopened] = rpc.mock.calls.map(([, args]) => args);
  expect(reopened).toEqual(opened);
  await expect(executeHeadlessRhinoTool('chat-a', 'canvas-a', RHINO_HEADLESS_BUILD_TOOL, { operation: 'remove', ids: [part.id] })).rejects.toThrow('未授权删除');
  await expect(original.exportModel()).rejects.toThrow('重新打开');
  expect((await prepare('chat-b', 'canvas-a')).hasExistingRevision).toBe(false);
  expect((await prepare('chat-a', 'canvas-b')).hasExistingRevision).toBe(false);
  await expect(resumed.exportModel()).rejects.toThrow('重新打开');
  await expect(executeHeadlessRhinoTool('chat-a', 'canvas-a', RHINO_HEADLESS_INSPECT_TOOL, {})).rejects.toThrow('已切换');
  expect(rpc.mock.calls).toHaveLength(4);
  for (const [, args] of rpc.mock.calls) expect(args).toMatchObject({ tool: 'context' });
});

it.each([[], [null], [{ ...part, valid: false }], [{ ...part, id: 'invalid' }], [part, { ...part, id: part.id.toUpperCase() }]])(
  'requires a nonempty inventory of distinct valid native objects', async (...objects) => {
    await prepare();
    expect((await prepare('chat-a', 'canvas-a', objects)).hasExistingRevision).toBe(false);
  });

it('keeps a missing explicit binding closed and refuses a stale inventory before a preview or export', async () => {
  storage.set('rhino-headless-workspace:chat-a:canvas-a', '-'.repeat(36));
  await expect(prepareBackgroundRhinoTurn('chat-a', 'canvas-a', 9, '', true)).rejects.toThrow('找不到');
  expect(rpc).not.toHaveBeenCalled();
  await prepare();
  const resumed = await prepare();
  rpc.mockResolvedValueOnce({ objects: [{ ...part, id: 'cc000000-0000-4000-8000-000000000001' }] });
  await expect(executeHeadlessRhinoTool('chat-a', 'canvas-a', RHINO_HEADLESS_INSPECT_TOOL, {})).rejects.toThrow('对象清单已变化');
  await expect(executeHeadlessRhinoTool('chat-a', 'canvas-a', RHINO_REFERENCE_REVIEW_TOOL, {})).rejects.toThrow('重新打开');
  await expect(resumed.exportModel()).rejects.toThrow('重新打开');
  expect(rpc).toHaveBeenCalledTimes(3);
});

it('does not persist a newly allocated UUID before its native workspace opens', async () => {
  rpc.mockRejectedValueOnce(new Error('kernel unavailable'));
  await expect(prepareBackgroundRhinoTurn('chat-a', 'canvas-a')).rejects.toThrow('kernel unavailable');
  await expect(prepareBackgroundRhinoTurn('chat-a', 'canvas-a', 9, '', true)).rejects.toThrow('找不到');
  expect(storage.size).toBe(0);
  expect(rpc).toHaveBeenCalledTimes(1);
});

it('requires a new commit for an edit and still checks the exported inventory against the committed result', async () => {
  await prepare();
  rpc.mockResolvedValueOnce({ objects: [part] });
  const edited = await prepareBackgroundRhinoTurn('chat-a', 'canvas-a', 9, '请修改这个模型并导出 .3dm');
  releases.push(edited.release);
  expect(edited.hasExistingRevision).toBe(true);
  await expect(edited.exportModel()).rejects.toThrow('尚未取得提交回执');
  expect(rpc).toHaveBeenCalledTimes(2);
  rpc.mockResolvedValueOnce({ committed: true, operation: 'move', objects: [part] });
  await executeHeadlessRhinoTool('chat-a', 'canvas-a', RHINO_HEADLESS_BUILD_TOOL, { operation: 'move', ids: [part.id], vector: [1, 0, 0] });
  rpc.mockResolvedValueOnce({ readback: { objects: [] } });
  await expect(edited.exportModel()).rejects.toThrow('对象 ID 不一致');
  rpc.mockResolvedValueOnce({ readback: { verified: true, objects: [part] } });
  await expect(edited.exportModel()).resolves.toMatchObject({ readback: { verified: true } });
});

it('allows requested local refinement to remove a superseded part while requiring remaining geometry',async () => {
  await prepare();
  const kept = {...part,id:'cc000000-0000-4000-8000-000000000002'};
  rpc.mockResolvedValueOnce({objects:[part,kept]});
  const turn = await prepareBackgroundRhinoTurn('chat-a','canvas-a',9,'\u7ee7\u7eed\u5b8c\u5584\uff0c\u5b8c\u6210\u540e\u628a\u6a21\u578b\u6587\u4ef6\u7ed9\u6211\u3002',true);
  releases.push(turn.release);
  rpc.mockResolvedValueOnce({operation:'remove',committed:true,objects:[kept]});
  await executeHeadlessRhinoTool('chat-a','canvas-a',RHINO_HEADLESS_BUILD_TOOL,{operation:'remove',ids:[part.id]});
  expect(rpc.mock.calls[rpc.mock.calls.length-1][1]).toMatchObject({tool:'build',arguments:{operation:'remove',requireRemainingPart:true}});
});
