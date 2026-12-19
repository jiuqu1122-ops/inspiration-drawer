import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatToolCall, ChatToolExecutionContext } from '../chat/model/chatTypes';
import { assessDshRhinoFinal, buildDshRhinoProductGuidance, guardDshRhinoTool, pendingRhinoModelRepair } from './dshRhinoAcceptance';
import { executeOfficialRhinoTool, getOfficialRhinoTools, hasOfficialRhinoTurn, hasOfficialRhinoWorkspace, prepareOfficialRhinoTurn } from './rhinoOfficialClient';
import { isRhinoCanvasLocked } from './rhinoProtocol';
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('./rhinoClient', () => ({ rhinoNativeFunctionName: (raw: string) => `rhino_native_${raw}` }));
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const target = { transport: 'official-mcp', slotId: 'slot-one', pid: 1234, port: 12345, documentId: 42, processToken: '638000000000000000', owned: true, version: '9.0.26300.9401' };
const rawTools = [
  { name: 'run_python', description: 'Execute Python', inputSchema: { type: 'object', required: ['script'], properties: { script: { type: 'string' }, slot: { type: 'string' } }, $defs: { Code: { type: 'string' } } } },
  { name: 'get_context', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'get_viewport_image', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'spawn_slot', inputSchema: { type: 'object' } }, { name: 'save_doc', inputSchema: { type: 'object' } },
];
const prepareResult = () => ({ accountId: 'a'.repeat(64), mode: 'draft', target: { ...target }, tools: rawTools,
  context: { identity: { pid: 1234, documentId: 42, objectCount: 0 }, objects: [] }, hasExistingRevision: false });
const ctx = (id = 'call-1'): ChatToolExecutionContext => ({ conversationId: conversationId, messageId: 'assistant-one', toolCallId: id, userText: '在Rhino建一个球体', recentMessages: [], executionSource: 'rhino' });
const snapshot = (objects: object[]) => ({ version: 1, documentId: 42, documentChanged: false, readOnly: true, units: 'Millimeters', tolerance: 0.01, objectCount: objects.length, objects });
const part = { id: 'a1111111-1111-4111-8111-111111111111', fingerprint: 'shape-one', valid: true, isValid: true, isSolid: true, solidOrientation: 'Outward', isBrep: true };
const failureTurn = (calls: ChatToolCall[]) => ({ conversationId, messageId: ctx().messageId, userText: ctx().userText,
  hasReferenceImage: false, officialDocumentId: target.documentId, calls });
const pythonCall = (id: string, error?: unknown): ChatToolCall => ({ id, messageId: ctx().messageId, toolName: 'rhino_native_run_python',
  argumentsJson: JSON.stringify({ script: 'build()' }), status: error ? 'error' : 'pending', createdAt: 1,
  resultJson: error ? JSON.stringify({ ...error, error: String(error) }) : undefined });
function emptyDraftFailure() {
  const readback = { verified: true, objectCount: 0, objects: [], units: 'Millimeters' };
  return { outcome: 'completed', toolOutcome: 'completed', target, mode: 'draft', operationId: 'call-one',
    emptyDraftUnchanged: true, beforeSnapshot: snapshot([]), afterSnapshot: snapshot([]), readback,
    result: { content: [{ type: 'text', text: JSON.stringify({ payload: { error: 'Failed', message: 'cavity result count 0' } }) }] },
    checkpoint: { outcome: 'completed', mode: 'draft', target, operationId: 'call-one:checkpoint', readback,
      sourceState: { pid: target.pid, processToken: target.processToken, documentId: target.documentId,
        pathBefore: '', pathAfter: '', pathPreserved: true, modifiedBefore: false, modifiedAfter: false, modifiedPreserved: true } } };
}
const releases: Array<() => void> = [];
let conversationId = '';
let sequence = 0;
async function prepare(options: { mode: 'draft' | 'live'; requestedMajor?: 8 | 9 } = { mode: 'draft' }, text = 'Rhino建模') {
  const turn = await prepareOfficialRhinoTurn(conversationId, 'canvas-one', text, options);
  releases.push(turn.release); return turn;
}
beforeEach(() => {
  conversationId = `official-conversation-${++sequence}`;
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), clear: () => values.clear() });
  invoke.mockReset();
});
afterEach(() => { releases.splice(0).forEach(release => release()); localStorage.clear(); });
describe('official Rhino conversation admission and native receipts', () => {
  it('uses raw official tools and an isolated persistent target without custom plugin IPC', async () => {
    invoke.mockResolvedValueOnce(prepareResult());
    const turn = await prepare();
    expect(invoke.mock.calls[0]).toEqual(['desktop_rhino_official_mcp', expect.objectContaining({ request: { action: 'prepare', mode: 'draft', useExistingWorkspace: false } })]);
    const offered = getOfficialRhinoTools(conversationId);
    expect(offered.map(tool => tool.function.name)).toEqual(['rhino_native_run_python', 'rhino_native_get_context', 'rhino_native_get_viewport_image']);
    expect(offered[0].function.parameters).toMatchObject({ required: ['script'], $defs: { Code: { type: 'string' } } });
    expect(offered[0].function.parameters.properties).not.toHaveProperty('slot');
    const guidance = buildDshRhinoProductGuidance({ conversationId: conversationId, userText: 'Rhino建模', hasReferenceImage: false }, offered);
    expect(guidance.instructions).toContain('RHINO_OFFICIAL_AGENT_V1');
    expect(guidance.instructions).not.toMatch(/DrawerGeometryStage|host automatically snapshots|headless_build/);
    turn.release();
    expect(hasOfficialRhinoTurn(conversationId)).toBe(false);
    expect(hasOfficialRhinoWorkspace(conversationId, 'canvas-one', 'draft')).toBe(true);
    expect(hasOfficialRhinoWorkspace(conversationId, 'canvas-one', 'live')).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1); // release must not close the router-owned draft
    expect(isRhinoCanvasLocked()).toBe(false);
  });
  it('checks actual geometry snapshots and keeps viewport pixels transient', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    invoke.mockResolvedValueOnce({ outcome: 'completed', target, operationId: 'call-1', beforeSnapshot: snapshot([]), afterSnapshot: snapshot([part]),
      result: { content: [{ type: 'text', text: 'one sphere' }], structuredContent: { created: 1 } }, checkpoint: { outcome: 'completed' } });
    const result = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'print(1)' }, ctx());
    expect(result).toMatchObject({ officialMcp: true, documentId: 42, geometryVerification: { status: 'passed', addedCount: 1, structuralOnly: true }, nativeResult: { structuredContent: { created: 1 } } });
    invoke.mockResolvedValueOnce({ outcome: 'completed', target, result: { content: [{ type: 'image', mimeType: 'image/png', data: pixel }] } });
    const view = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_viewport_image', {}, ctx('viewport'));
    expect(view).toMatchObject({ viewportImageCount: 1, transientRhinoImages: [{ data: pixel }], nativeResult: { content: [{ pixelsOmitted: true }] } });
    expect(JSON.stringify(view.nativeResult)).not.toContain(pixel);
  });
  it('never dispatches model-supplied targets or missing call identities', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'x', slot: 'other' }, ctx())).rejects.toThrow('绑定');
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'x' }, { ...ctx(), toolCallId: undefined })).rejects.toThrow('标识');
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_headless_build', { operation: 'box' }, ctx())).rejects.toThrow('目录');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('stops later writes on unknown but permits read-only diagnosis without replay', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    invoke.mockResolvedValueOnce({ outcome: 'unknown', error: 'connection lost after dispatch' });
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'x' }, ctx())).rejects.toThrow('RHINO_NATIVE_OUTCOME_UNCONFIRMED');
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'changed' }, ctx('call-2'))).rejects.toThrow('只允许检查');
    invoke.mockResolvedValueOnce({ outcome: 'completed', target, result: { content: [{ type: 'text', text: 'current state' }] } });
    await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_context', {}, ctx('read'));
    expect(invoke.mock.calls.filter(([, payload]) => payload.request.name === 'run_python')).toHaveLength(1);
  });
  it('never trusts a preflight code alone or downgrades an unknown write after a failed post-check', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    const error = { code: 'RHINO_MCP_NUGET_UNAVAILABLE', message: 'unverified failure' };
    const run = (id: string) => executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'x' }, ctx(id));
    invoke.mockResolvedValueOnce({ outcome: 'rejected', target, error });
    await expect(run('missing-dispatch-flag')).rejects.toThrow('unverified failure');
    invoke.mockResolvedValueOnce({ outcome: 'unknown', target, inspectionFailed: true, writeBlocked: true,
      toolOutcome: 'completed', error: { code: 'RHINO_MCP_INSPECTION_FAILED' } });
    await expect(run('unknown')).rejects.toThrow('RHINO_NATIVE_OUTCOME_UNCONFIRMED');
    await expect(run('blocked')).rejects.toThrow('只允许检查');
    expect(invoke).toHaveBeenCalledTimes(3);
  });
  it('sends a quoted document name to Native without discovering our panel plugin', async () => {
    invoke.mockResolvedValueOnce({ ...prepareResult(), mode: 'live', target: { ...target, owned: false },
      context: { identity: { documentId: 42, documentName: '茶壶.3dm' }, rawContext: {} } });
    const turn = await prepare({ mode: 'live' }, '在名为“茶壶.3dm”的Rhino文档里修改壶嘴');
    expect(turn.documentName).toBe('茶壶.3dm');
    expect(invoke.mock.calls[0][1].request).toMatchObject({ mode: 'live', documentName: '茶壶.3dm' });
  });
  it.each(['draft','live'] as const)('retains a %s target admitted before the initial context or catalog failed', async mode => {
    const bound = { ...prepareResult(), mode, target: { ...target, owned: mode === 'draft' } };
    invoke.mockRejectedValueOnce(new Error('context unavailable')).mockResolvedValueOnce(bound);
    await expect(prepare({ mode })).rejects.toThrow('context unavailable');
    expect(isRhinoCanvasLocked()).toBe(false);
    expect(hasOfficialRhinoTurn(conversationId)).toBe(false);
    expect(invoke.mock.calls[1]?.[1].request).toEqual({ action: 'inspect' });
    expect(hasOfficialRhinoWorkspace(conversationId, 'canvas-one', mode)).toBe(true);
    invoke.mockResolvedValueOnce(bound);
    await prepare({ mode });
    expect(invoke.mock.calls[2][1]).toMatchObject({ workspaceId: invoke.mock.calls[0][1].workspaceId, expectedAccountId: bound.accountId });
  });
  it('does not turn a failed preflight with no native binding into a live workspace', async () => {
    invoke.mockRejectedValueOnce(new Error('no matching document')).mockResolvedValueOnce({accountId: 'a'.repeat(64), mode: null, target: null});
    await expect(prepare({ mode: 'live' })).rejects.toThrow('no matching document');
    expect(hasOfficialRhinoWorkspace(conversationId, 'canvas-one')).toBe(false);
  });
  it('pins the original account and requires the admitted workpiece even on a fresh prompt', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); const first = await prepare(); first.release();
    invoke.mockRejectedValueOnce(new Error('钱包账户已切换'));
    await expect(prepare()).rejects.toThrow('钱包账户已切换');
    expect(invoke.mock.calls[1][1]).toMatchObject({ expectedAccountId: prepareResult().accountId,
      workspaceId: invoke.mock.calls[0][1].workspaceId, request: { useExistingWorkspace: true } });
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('releases locks on invalid ownership and refuses a target change within one workspace', async () => {
    invoke.mockResolvedValueOnce({ ...prepareResult(), target: { ...target, owned: false } });
    await expect(prepare()).rejects.toThrow('绑定');
    expect(isRhinoCanvasLocked()).toBe(false);
    invoke.mockResolvedValueOnce(prepareResult()); const turn = await prepare(); turn.release();
    await expect(prepare({ mode: 'live' })).rejects.toThrow('新对话');
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('resumes a previously pinned live document with objects before any file export, but not a cleared one', async () => {
    const live = (objectCount: number) => ({ ...prepareResult(), mode: 'live', target: { ...target, owned: false },
      context: { identity: { documentId: 42, objectCount } } });
    invoke.mockResolvedValueOnce(live(2));
    const first = await prepare({mode:'live'});
    expect(first.hasExistingRevision).toBe(false);
    first.release();
    invoke.mockResolvedValueOnce(live(3));
    const second = await prepare({mode:'live'});
    expect(second.hasExistingRevision).toBe(true);
    second.release();
    invoke.mockResolvedValueOnce({...live(0),hasExistingRevision:true});
    expect((await prepare({mode:'live'})).hasExistingRevision).toBe(false);
  });
  it('requires a verified file and exact target for exported model delivery', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); const turn = await prepare();
    invoke.mockResolvedValueOnce({ target: { ...target, documentId: 99 }, readback: { verified: true }, files: [{ path: 'other.3dm' }] });
    await expect(turn.exportModel()).rejects.toThrow('重新读取验证');
    invoke.mockResolvedValueOnce({ target, source: 'rhino', documentId: 0, readback: { verified: true }, files: [{ id: 'b'.repeat(32), path: 'verified.3dm', format: '3dm' }] });
    await expect(turn.exportModel()).resolves.toMatchObject({ files: [{ format: '3dm' }] });
  });
  it('keeps a received oversized success completed instead of offering a second write', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    invoke.mockResolvedValueOnce({ outcome: 'completed', resultOmitted: true, resultBytes: 20_000_000, resultHash: 'hash', target });
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'x' }, ctx())).resolves.toMatchObject({ resultOmitted: true });
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('retains the official short geometry failure and verified empty draft without replaying the script', async () => {
    invoke.mockResolvedValueOnce(prepareResult()).mockResolvedValueOnce(emptyDraftFailure());
    await prepare();
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'cut()' }, ctx()))
      .rejects.toMatchObject({ name: 'RhinoDocumentGeometryWriteError', message: expect.stringContaining('cavity result count 0'),
        geometryVerification: { documentId: 42, documentChanged: false, writeFailed: true, documentWriteWasDispatched: true,
          verifiedEmptyDraft: true, status: 'no_geometry_change', beforeObjectCount: 0, afterObjectCount: 0 } });
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('does not promote a short error without consistent host, snapshot and checkpoint evidence', async () => {
    const { checkpoint, result } = emptyDraftFailure();
    for (const patch of [
      { toolOutcome: 'unknown' }, { writeBlocked: true }, { inspectionFailed: true }, { resultOmitted: true },
      { emptyDraftUnchanged: undefined }, { mode: 'live' }, { beforeSnapshot: undefined }, { afterSnapshot: snapshot([part]) },
      { afterSnapshot: { ...snapshot([]), tolerance: 0.1 } }, { readback: { ...checkpoint.readback, objectCount: 1 } },
      { checkpoint: { ...checkpoint, operationId: 'another:checkpoint' } }, { checkpoint: { ...checkpoint, outcome: 'unknown' } },
      { checkpoint: { ...checkpoint, target: { ...target, pid: 4321 } } },
      { checkpoint: { ...checkpoint, sourceState: { ...checkpoint.sourceState, modifiedBefore: true } } },
      { checkpoint: { ...checkpoint, readback: { ...checkpoint.readback, verified: false } } },
      { result: { ...result, structuredContent: { error: 'timeout' } } },
      { result: { content: [...result.content, { type: 'text', text: 'extra output' }] } },
    ]) {
      conversationId = 'negative-proof-' + ++sequence;
      invoke.mockResolvedValueOnce(prepareResult()).mockResolvedValueOnce({ ...emptyDraftFailure(), ...patch });
      await prepare();
      await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'cut()' }, ctx()))
        .rejects.toMatchObject({ name: 'RhinoNativeMcpToolError' });
    }
  });
  it('rejects an outer-success Python traceback while preserving verified partial-write facts', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    invoke.mockResolvedValueOnce({ outcome: 'completed', target, beforeSnapshot: snapshot([]), afterSnapshot: snapshot([part]), result: { content: [{ type: 'text', text: JSON.stringify({ payload: { stdout: '', stderr: 'Traceback (most recent call last):\n  File "<python>", line 2\nKeyError: missing' } }) }] } });
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'x' }, ctx())).rejects.toMatchObject({
      name: 'RhinoDocumentGeometryWriteError', geometryVerification: { writeFailed: true, documentWriteWasDispatched: true, addedCount: 1 },
    });
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('keeps changed geometry separate from completion, replay and unbound or reused readbacks', async () => {
    const result = { content: [{ type: 'text', text: JSON.stringify({ payload: { error: 'Failed', message: 'private text' } }) }] };
    invoke.mockResolvedValueOnce(prepareResult()).mockResolvedValueOnce({
      outcome: 'completed', toolOutcome: 'completed', mode: 'draft', target, result, beforeSnapshot: snapshot([part]),
      afterSnapshot: snapshot([{ ...part, fingerprint: 'new' }]),
    });
    const turn = await prepare();
    const error = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'build()' }, ctx()).catch(e => e);
    expect(error).toMatchObject({ name: 'RhinoNativeMcpToolError', partialWriteEvidence: {
      toolCallId: 'call-1', documentId: 42, changedCount: 1, addedCount: 0, deletedCount: 0 } });
    expect(error).not.toHaveProperty('geometryVerification');
    const failed = pythonCall('call-1', error);
    const context = (patch: object = {}): ChatToolCall => ({ ...failed, id: 'read', toolName: 'rhino_native_get_context',
      status: 'completed', argumentsJson: '{}', resultJson: JSON.stringify({ source: 'rhino', documentId: 42, officialMcp: true,
        officialTarget: target, content: '{"payload":{"document":{"objectCount":1,"layerCount":5}}}', ...patch }) });
    const report = (read = context()) => assessDshRhinoFinal(failureTurn([failed, read]));
    expect(report()).toMatchObject({ canClaimCompleted: false, reason: expect.stringContaining('修改 1 个') });
    expect(report().reason).toContain('5 个图层');
    expect(report().reason).not.toMatch(/private text|切回/);
    for (const patch of [{ reusedCompletedReceipt: true }, { outcomeUnknown: true }, { documentId: 43 },
      { officialTarget: { ...target, processToken: '638000000000000012' } }, { officialMcp: false },
      { content: '{"payload":{"document":{"objectCount":5,"layerCount":5}}}' },
      { content: '{"isError":true,"payload":{"document":{"objectCount":1,"layerCount":5}}}' }])
      expect(report(context(patch)).reason).not.toContain('图层');
    expect(report({ ...context(), messageId: 'previous' }).reason).not.toContain('图层');
    for (const changed of [pythonCall('previous-call', error), pythonCall('call-1', { ...error, outcomeUnknown: true }),
      pythonCall('call-1', { ...error, partialWriteEvidence: { ...error.partialWriteEvidence, changedCount: 2 } })])
      expect(assessDshRhinoFinal(failureTurn([changed])).reason).toContain('无法确认');
    const retry = pythonCall('retry');
    expect(guardDshRhinoTool(failureTurn([failed, context(), retry]), retry).allow).toBe(false);
    expect(pendingRhinoModelRepair(failureTurn([failed, context()]))).toBeUndefined();
    turn.release();
    expect(report().reason).toContain('无法确认');
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it.each(['same process', 'different process'])('reports a changed target without treating snapshots as evidence (%s)', async mode => {
    const other = mode === 'same process' ? { ...target, documentId: 43 } : { ...target, processToken: '638000000000000012' };
    invoke.mockResolvedValueOnce(prepareResult()).mockResolvedValueOnce({ outcome: 'completed', mode: 'draft', target: other,
      toolOutcome: 'completed', beforeSnapshot: snapshot([]), afterSnapshot: snapshot([part]), result: { content: [] } });
    await prepare();
    const error = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'build()' }, ctx()).catch(e => e);
    expect(error).not.toHaveProperty('partialWriteEvidence');
    const report = assessDshRhinoFinal(failureTurn([pythonCall('call-1', error)]));
    expect(report.canClaimCompleted).toBe(false);
    expect(report.reason).toContain(mode === 'same process' ? '切回本次建模的原文档' : '无法核实原 Rhino 实例');
    expect(report.reason).not.toContain('新增');
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'other()' }, ctx('next'))).rejects.toThrow('只允许检查');
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('never turns a constructor error into a repair permit, even with a verified unchanged draft', async () => {
    const failure = emptyDraftFailure();
    failure.result.content[0].text = JSON.stringify({ payload: { error: 'Failed',
      message: 'Rhino.Geometry.Circle value cannot be converted to Rhino.Geometry.Plane in method Void .ctor(Rhino.Geometry.Plane, Double, Double)' } });
    invoke.mockResolvedValueOnce(prepareResult()).mockResolvedValueOnce(failure);
    await prepare();
    const error = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'build()' }, ctx()).catch(e => e);
    expect(error).toMatchObject({ name: 'RhinoNativeMcpToolError', message: expect.stringContaining('需要平面（Plane）') });
    expect(error).not.toHaveProperty('geometryVerification');
    expect(error).not.toHaveProperty('partialWriteEvidence');
    const failed = pythonCall('call-1', error);
    expect(pendingRhinoModelRepair(failureTurn([failed]))).toBeUndefined();
  });
  it('does not accept a terminal success without its bound document identity', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    invoke.mockResolvedValueOnce({ outcome: 'completed', result: { content: [{ type: 'text', text: 'success' }] } });
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'x' }, ctx())).rejects.toThrow('缺少原文档身份');
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'changed' }, ctx('other'))).rejects.toThrow('只允许检查');
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('keeps the same workpiece after a turn even when UI storage cannot persist it', async () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, clear: () => {} });
    invoke.mockResolvedValueOnce(prepareResult()); const first = await prepare(); first.release();
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    expect(invoke.mock.calls[1][1].workspaceId).toBe(invoke.mock.calls[0][1].workspaceId);
  });
  it('stops before a model turn when code permission is missing and preserves the admitted workpiece', async () => {
    invoke.mockResolvedValueOnce({ ...prepareResult(), requiresFullPermission: true, tools: [rawTools[1]] });
    await expect(prepare({ mode: 'draft' }, '在Rhino帮我建立一个球体')).rejects.toThrow('完全权限');
    expect(hasOfficialRhinoTurn(conversationId)).toBe(false);
    expect(isRhinoCanvasLocked()).toBe(false);
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    expect(invoke.mock.calls[1][1].workspaceId).toBe(invoke.mock.calls[0][1].workspaceId);
  });
  it('unwraps the real official viewport envelope and removes pixels from both history representations', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    const wrapped = { content: [{ type: 'text', text: '{"width":1,"height":1}' }, { type: 'image', mimeType: 'image/png', data: pixel }] };
    invoke.mockResolvedValueOnce({ outcome: 'completed', target, result: { content: [{ type: 'text', text: JSON.stringify(wrapped) }], structuredContent: wrapped } });
    const result = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_viewport_image', {}, ctx('wrapped-view'));
    expect(result).toMatchObject({ viewportImageCount: 1, transientRhinoImages: [{ data: pixel }] });
    expect(JSON.stringify({ content: result.content, result: result.nativeResult })).not.toContain(pixel);
    expect(JSON.stringify(result.nativeResult)).toContain('pixelsOmitted');
  });
  it('does not turn a Python print or malformed viewport bytes into an observed image', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    invoke.mockResolvedValueOnce({ outcome: 'completed', target, result: { content: [{ type: 'text', text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: pixel }] }) }] } });
    const printed = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'print("a picture")' }, ctx('printed'));
    expect(printed).not.toHaveProperty('transientRhinoImages');
    invoke.mockResolvedValueOnce({ outcome: 'completed', target, result: { content: [{ type: 'text', text: JSON.stringify({ content: [{ type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }] }) }] } });
    const invalid = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_viewport_image', {}, ctx('invalid-picture'));
    expect(invalid).toMatchObject({ viewportImageCount: 0 });
    expect(invalid).not.toHaveProperty('transientRhinoImages');
  });
  it('rejects PID reuse even when port, slot name and first document serial match', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    invoke.mockResolvedValueOnce({ outcome: 'completed', target: { ...target, processToken: '638000000000000001' }, result: { content: [{ type: 'text', text: 'wrong process lifetime' }] } });
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_context', {}, ctx('stale-process'))).rejects.toThrow('文档身份不匹配');
  });
  it.each(['outer', 'inner', 'structured'])('never promotes images from a failed %s viewport receipt', async where => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    const content = [{ type: 'image', mimeType: 'image/png', data: pixel }];
    const result = where === 'outer' ? { isError: true, content }
      : where === 'inner' ? { content: [{ type: 'text', text: JSON.stringify({ isError: true, content }) }] }
        : { content, structuredContent: { isError: true, content } };
    invoke.mockResolvedValueOnce({ outcome: 'completed', target, result });
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_viewport_image', {}, ctx('bad-view'))).rejects.toMatchObject({ name: 'RhinoNativeMcpToolError' });
  });
  it('reads Python failure diagnostics through the official nested MCP text envelope', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    const pythonResult = { payload: { stdout: '', stderr: 'Traceback (most recent call last):\\n  File \\u0022<python>\\u0022, line 2\\nKeyError: missing' } };
    invoke.mockResolvedValueOnce({ outcome: 'completed', target, beforeSnapshot: snapshot([]), afterSnapshot: snapshot([part]),
      result: { content: [{ type: 'text', text: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(pythonResult) }] }) }] } });
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'x' }, ctx('nested-failure'))).rejects.toMatchObject({
      name: 'RhinoDocumentGeometryWriteError', geometryVerification: { writeFailed: true, addedCount: 1 },
    });
  });
  it('retains a nested Python MCP error flag even without a traceback', async () => {
    invoke.mockResolvedValueOnce(prepareResult()); await prepare();
    invoke.mockResolvedValueOnce({ outcome: 'completed', target, result: { content: [{ type: 'text', text: JSON.stringify({ isError: true, content: [{ type: 'text', text: 'The script failed.' }] }) }] } });
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'x' }, ctx('inner-script-error'))).rejects.toMatchObject({ name: 'RhinoNativeMcpToolError' });
  });
});
