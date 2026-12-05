import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { ChatToolCall } from '../chat/model/chatTypes';
import { headlessGeometryRejection } from './rhinoArgumentRecovery';
import { uncutRhinoDraftSummary, executeHeadlessRhinoTool, getHeadlessRhinoTools, prepareBackgroundRhinoTurn, RHINO_HEADLESS_BUILD_TOOL } from './rhinoHeadless';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const release: Array<() => void> = [];
const smooth = { operation: 'loft', profileCurve: 'smooth' };
const probes = { operation: 'difference', removedMaterialPoints: [[1, 2, 3]] };
const send = (conversation: string, args: Record<string, unknown>) => executeHeadlessRhinoTool(conversation, 'canvas', RHINO_HEADLESS_BUILD_TOOL, args);
async function prepare(id: string, context: Record<string, unknown>, major: 8 | 9) {
  rpc.mockResolvedValueOnce({ rhinoVersion: `${major}.0`, ...context });
  const turn = await prepareBackgroundRhinoTurn(id, 'canvas', major);
  release.push(turn.release);
  expect(rpc).toHaveBeenLastCalledWith('rhino_headless_mcp_call', expect.objectContaining({ conversationId: id, tool: 'context', requestedMajor: major }));
}
beforeEach(() => {
  rpc.mockReset().mockResolvedValue({ committed: true });
  vi.stubGlobal('localStorage', { getItem: () => '00000000-0000-0000-0000-000000000001' });
});
afterEach(() => { while (release.length) release.pop()!(); vi.unstubAllGlobals(); });

describe('headless surface capabilities', () => {
  it.each([{}, { capabilities: null }, { capabilities: ['smoothLoftProfiles'] },
    { capabilities: { smoothLoftProfiles: 'true', removedMaterialPoints: 1 } }])('rejects missing/malformed flags without sending a build: %j', async context => {
    await prepare('old', context, 9);
    for (const args of [smooth, probes, { operation: 'box', transparency: 0 }, { operation: 'subd', transparency: 0.82 }, { operation: 'loft', profileCurve: 'polyline' }, { operation: 'box', removedMaterialPoints: null }]) {
      await expect(send('old', args)).rejects.toMatchObject({ dispatched: false });
    }
    expect(rpc).toHaveBeenCalledTimes(1);
    for (const operation of ['loft', 'difference']) await expect(send('old', { operation })).resolves.toEqual({ committed: true });
    expect(rpc).toHaveBeenCalledTimes(3);
  });
  it('checks each bit on the selected session, not the Rhino major, and refreshes it on re-prepare', async () => {
    await prepare('a', { capabilities: { smoothLoftProfiles: true } }, 8);
    await prepare('b', { capabilities: { removedMaterialPoints: true } }, 9);
    await expect(send('a', probes)).rejects.toMatchObject({ dispatched: false });
    await expect(send('b', smooth)).rejects.toMatchObject({ dispatched: false });
    for (const [id, args] of [['a', smooth], ['b', probes]] as const) {
      await send(id, args);
      expect(rpc).toHaveBeenLastCalledWith('rhino_headless_mcp_call', { conversationId: id, workspaceId: expect.any(String), tool: 'build', arguments: args });
    }
    await prepare('a', {}, 8);
    await expect(send('a', smooth)).rejects.toMatchObject({ dispatched: false });
    expect(rpc).toHaveBeenCalledTimes(5);
  });
  it('negotiates exact rounded sections independently of smooth profiles on the bound host', async () => {
    const args = { operation: 'loft', roundedRectangleSections: [
      { center: [5, -1, 2], width: 36, depth: 17, radius: 3 },
      { center: [2, -4, 16], width: 24, depth: 22, radius: 5 },
    ] };
    await prepare('legacySmooth', { capabilities: { smoothLoftProfiles: true, roundedRectangleSections: 'true' } }, 9);
    await expect(send('legacySmooth', args)).rejects.toMatchObject({ dispatched: false, message: expect.stringContaining('roundedRectangleSections') });
    expect(rpc).toHaveBeenCalledTimes(1);
    await send('legacySmooth', smooth);
    await prepare('exact', { capabilities: { roundedRectangleSections: true } }, 8);
    await send('exact', args);
    expect(rpc).toHaveBeenLastCalledWith('rhino_headless_mcp_call', expect.objectContaining({ conversationId: 'exact', tool: 'build', arguments: args }));
    await expect(send('exact', smooth)).rejects.toMatchObject({ dispatched: false });
    await prepare('exact', { capabilities: {} }, 8);
    await expect(send('exact', args)).rejects.toMatchObject({ dispatched: false });
  });
  it('uses the same geometry guidance across briefs and preserves an explicitly requested polygonal loft', async () => {
    const requests = ['用参考图做收纳盒，174×100×116', '设计光学仪器的偏置光阑支架'];
    const instructions = [];
    for (const [index, request] of requests.entries()) {
      const id = 'geometry-' + index;
      rpc.mockResolvedValueOnce({ capabilities: { roundedRectangleSections: true } });
      const turn = await prepareBackgroundRhinoTurn(id, 'canvas', 9, request);
      release.push(turn.release);
      instructions.push(turn.modelingInstruction);
      const args = { operation: 'loft', sections: [[[0,0,0],[3,0,0],[0,2,0]], [[1,0,2],[3,0,2],[1,2,2]]] };
      await send(id, args);
      expect(rpc).toHaveBeenLastCalledWith('rhino_headless_mcp_call', expect.objectContaining({ arguments: args }));
    }
    expect(instructions[0]).toBe(instructions[1]);
    expect(instructions[0]).toContain('blind cavity');
    expect(instructions[0]).toContain('through-hole');
    expect(instructions[0]).toContain('open cross-section');
  });
  it('requires a separate preserveIds capability and never manufactures a materialRemoval receipt', async () => {
    const args = { ...probes, preserveIds: ['part'] };
    await prepare('cut', { capabilities: { removedMaterialPoints: true } }, 9);
    await expect(send('cut', args)).rejects.toMatchObject({ dispatched: false, message: expect.stringContaining('preserveIds') });
    expect(rpc).toHaveBeenCalledTimes(1);
    await prepare('keep', { capabilities: { preserveIds: true } }, 8);
    await expect(send('keep', args)).rejects.toMatchObject({ dispatched: false, message: expect.stringContaining('removedMaterialPoints') });
    await expect(send('keep', { operation: 'difference', preserveIds: ['part'] })).resolves.toEqual({ committed: true });
    await prepare('both', { capabilities: { removedMaterialPoints: true, preserveIds: true } }, 8);
    const receipt = { committed: true, materialRemoval: { status: 'passed', witnessCount: 1, targetId: 'target', resultIds: ['result'], preservedIds: ['part'] } };
    rpc.mockResolvedValueOnce(receipt);
    await expect(send('both', args)).resolves.toBe(receipt);
    expect(rpc).toHaveBeenLastCalledWith('rhino_headless_mcp_call', expect.objectContaining({ tool: 'build', arguments: args }));
  });
  it('offers an atomic cutter correction only on the bound host advertising it', async () => {
    const args = { ...probes, name: 'Hollow container', ids: ['body', 'cutter'], preserveIds: ['lid'],
      cutterExtension: { direction: '+Z', distance: 4 } };
    await prepare('installed', { capabilities: { removedMaterialPoints: true, preserveIds: true } }, 9);
    await expect(send('installed', args)).rejects.toMatchObject({ dispatched: false, message: expect.stringContaining('cutterExtension') });
    expect(rpc).toHaveBeenCalledTimes(1);
    await prepare('updated', { capabilities: { cutterExtension: true, removedMaterialPoints: true, preserveIds: true } }, 9);
    await send('updated', args);
    expect(rpc).toHaveBeenLastCalledWith('rhino_headless_mcp_call', expect.objectContaining({ tool: 'build', arguments: args }));
    const failure = headlessGeometryRejection(RHINO_HEADLESS_BUILD_TOOL, Object.assign(new Error('差集未返回实体。'), { dispatched: true }), args);
    expect(failure.instruction).toContain('Changing removedMaterialPoints alone');
    expect(failure.documentChanged).toBe(false);
  });
  it('describes unconsumed cutters only from verified draft readback after the rejected difference', () => {
    const failed: ChatToolCall = { messageId: 'm', id: 'f', toolName: RHINO_HEADLESS_BUILD_TOOL, status: 'error', createdAt: 1,
      argumentsJson: '{"operation":"difference","ids":["a","b"]}', resultJson: '{"documentChanged":false}' };
    const proof = { verified: true, objects: [{ id: 'A', name: 'outer' }, { id: 'b' }, { id: 'lid' }] };
    expect(uncutRhinoDraftSummary([failed], proof)).toContain('主体「outer」及 1 个刀具体');
    expect(uncutRhinoDraftSummary([failed], { ...proof, verified: false })).toBeUndefined();
    expect(uncutRhinoDraftSummary([failed], { ...proof, objects: [{ id: 'a' }, null] })).toBeUndefined();
    expect(uncutRhinoDraftSummary([{ ...failed, resultJson: '{}' }], proof)).toBeUndefined();
    expect(uncutRhinoDraftSummary([failed, { ...failed, status: 'completed' }], proof)).toBeUndefined();
  });
  it('passes numeric object transparency only to an advertising kernel', async () => {
    await prepare('transparent', { capabilities: { objectTransparency: true } }, 8);
    for (const transparency of [0, 0.74, 1]) {
      const args = { operation: 'box', size: [10, 8, 4], color: '#C0D4DB', transparency };
      await send('transparent', args);
      expect(rpc).toHaveBeenLastCalledWith('rhino_headless_mcp_call', expect.objectContaining({ arguments: args }));
    }
  });
  it('publishes bounded opt-in arguments without changing required arguments', () => {
    const build = getHeadlessRhinoTools().find(t => t.function.name === RHINO_HEADLESS_BUILD_TOOL)!;
    expect(build.function.parameters).toMatchObject({ required: ['operation'], properties: {
      transparency: { minimum: 0, maximum: 1 },
      cutterExtension: { required: ['direction', 'distance'], properties: { distance: { minimum: 0.05, maximum: 100000 } } },
      profileCurve: { enum: ['polyline', 'smooth'] },
      sections: { minItems: 2, maxItems: 12, items: { maxItems: 80 } },
      roundedRectangleSections: { minItems: 2, maxItems: 12, items: { additionalProperties: false,
        required: ['center', 'width', 'depth', 'radius'], properties: { center: { minItems: 3, maxItems: 3 }, radius: { minimum: 0.05 } } } },
      preserveIds: { minItems: 1, maxItems: 16, uniqueItems: true },
      removedMaterialPoints: { minItems: 1, maxItems: 32, items: { minItems: 3, maxItems: 3 } },
    } });
  });
});
