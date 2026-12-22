import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatToolCall, ChatToolExecutionContext } from '../chat/model/chatTypes';
import { assessDshRhinoFinal, buildDshRhinoProductGuidance, guardDshRhinoTool, hasVerifiedRhinoScriptRepair, pendingRhinoModelRepair } from './dshRhinoAcceptance';
import { executeOfficialRhinoTool, getOfficialRhinoTools, hasOfficialRhinoTurn, hasOfficialRhinoWorkspace, prepareOfficialRhinoTurn } from './rhinoOfficialClient';
import { isRhinoCanvasLocked } from './rhinoProtocol';
import { resolveRhinoInputs } from './rhinoOfficialInputs';
import { rhinoArgumentRejection } from './rhinoArgumentRecovery';
import { dshRhinoTerminalRecoveryIssue } from './dshRhinoAcceptance';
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
async function prepare(options: { mode: 'draft' | 'live'; requestedMajor?: 8 | 9; useExistingWorkspace?: boolean } = { mode: 'draft' }, text = 'Rhino建模') {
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

describe('official Rhino viewport camera and correction', () => {
  const tool = 'rhino_native_get_viewport_image';
  const framing = { view: 'perspective', displayMode: 'Shaded', width: 900, height: 650 };
  const camera = { ...framing, target: { x: 0, y: 0, z: 0 }, cameraLocation: { x: 130, y: -150, z: 105 },
    boxMin: { x: -65, y: -38, z: -12 }, boxMax: { x: 65, y: 38, z: 14 }, zoom: 1.1 };
  const picture = { outcome: 'completed', target, result: { content: [{ type: 'image', mimeType: 'image/png', data: pixel }] } };
  const invalidParams = { isError: true, content: [{ type: 'text', text: 'Invalid parameter: cameraLocation' }] };
  const rejected = { outcome: 'completed', target, result: invalidParams };
  const capture = (context = ctx('preview')) => executeOfficialRhinoTool(conversationId, 'canvas-one', tool, camera, context);
  const bind = async () => { invoke.mockResolvedValueOnce(prepareResult()); await prepare(); };
  const second = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const rendered = { ...picture, result: { content: [{ type:'text', text:JSON.stringify({content:[
    { type: 'image', mimeType:'image/png', data:second },
  ]}) }] } };
  const bindViews = async (live = false, modes = ['Shaded','Rendered']) => {
    const mode = live ? 'live' : 'draft';
    invoke.mockResolvedValueOnce({ ...prepareResult(), mode, target:{...target,owned:!live},
      tools:[{name:'get_viewport_image', annotations:{readOnlyHint:false, destructiveHint:false},
        inputSchema:{type:'object',properties:{displayMode:{type:'string',enum:modes}}} }] });
    return prepare({mode});
  };
  it('captures Shaded then refreshed Rendered pixels with identical framing on a bound draft', async () => {
    const turn = await bindViews();
    expect(turn.modelingInstruction).toContain('createdIds');
    expect(turn.modelingInstruction).toContain('Shaded');
    invoke.mockResolvedValueOnce(picture).mockResolvedValueOnce(picture).mockResolvedValueOnce(rendered);
    vi.useFakeTimers();
    try {
      const pending = capture();
      await vi.advanceTimersByTimeAsync(349);
      expect(invoke).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;
      expect(result).toMatchObject({viewportImageCount:2,transientRhinoImages:[{data:pixel},{data:second}]});
      const {transientRhinoImages: _images,...history} = result;
      expect(JSON.stringify(history)).not.toContain(pixel);
      expect(JSON.stringify(history)).not.toContain(second);
      const calls = invoke.mock.calls.slice(1).map(([,call]) => call);
      expect(new Set(calls.map(call=>call.request.callId)).size).toBe(3);
      const view = { ...camera,displayMode:'Rendered' };
      expect(calls.map(call=>call.request.args)).toEqual([camera,view,view]);
      for (const call of calls) expect(call).toMatchObject({conversationId,workspaceId:calls[0].workspaceId,
        expectedAccountId:'a'.repeat(64),request:{action:'call',name:'get_viewport_image'}});
    } finally { vi.useRealTimers(); }
  });
  it.each(['stale','wrong target','invalid','error','unknown','transport'])('preserves export after optional %s capture', async issue => {
    const turn = await bindViews();
    invoke.mockResolvedValueOnce(picture);
    if (issue === 'transport') invoke.mockRejectedValueOnce(new Error('display busy'));
    else if (issue === 'unknown') invoke.mockResolvedValueOnce({...picture,outcome:'unknown'});
    else if (issue === 'wrong target') invoke.mockResolvedValueOnce({...rendered,target:{...target,processToken:'638100000000000000'}});
    else if (issue === 'error') invoke.mockResolvedValueOnce({...rendered,result:{...rendered.result,isError:true}});
    else if (issue === 'invalid') invoke.mockResolvedValueOnce({...picture,result:{content:[]}});
    else invoke.mockResolvedValueOnce(rendered).mockResolvedValueOnce(picture);
    const result = await executeOfficialRhinoTool(conversationId,'canvas-one',tool,{},ctx('main'));
    expect(result).toMatchObject({viewportImageCount:1,transientRhinoImages:[{data:pixel}]});
    expect(invoke.mock.calls[1][1].request.args).toEqual({displayMode:'Shaded'});
    expect(invoke).toHaveBeenCalledTimes(issue === 'stale' ? 4 : 3);
    const file = { target, readback:{verified:true}, files:[{id:'saved'}] };
    invoke.mockResolvedValueOnce(file);
    await expect(turn.exportModel()).resolves.toEqual(file);
  });
  it('cancels during display refresh without dispatching a further frame', async () => {
    await bindViews();
    const controller = new AbortController();
    invoke.mockResolvedValueOnce(picture).mockResolvedValueOnce(picture);
    vi.useFakeTimers();
    try {
      const pending = capture({...ctx(),signal:controller.signal});
      await vi.advanceTimersByTimeAsync(1);
      expect(invoke).toHaveBeenCalledTimes(3);
      controller.abort();
      await expect(pending).rejects.toMatchObject({name:'AbortError'});
      await vi.advanceTimersByTimeAsync(400);
      expect(invoke).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });
  it.each(['live','unsupported','explicit'])('does not change an %s viewport mode',async kind => {
    await bindViews(kind==='live',kind==='unsupported'?['Shaded']:undefined);
    invoke.mockResolvedValueOnce({...picture,target:{...target,owned:kind!=='live'}});
    const args = kind==='explicit' ? {...camera,displayMode:'Rendered'} : camera;
    const observed = await executeOfficialRhinoTool(conversationId,'canvas-one',tool,args,ctx());
    expect(observed.viewportImageCount).toBe(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1][1].request.args).toEqual(args);
  });
  const bindAssembly = async (description = 'Fit the viewport to the bounding box.', invalid = false) => {
    const xyz = { type: 'object', properties: { x: {type:'number'}, y: {type:'number'}, z: {type:'number'} } };
    invoke.mockResolvedValueOnce({ ...prepareResult(), partialRepairVersion: 1, tools: rawTools.map(t => t.name === 'get_viewport_image'
      ? { ...t, description, inputSchema: { type: 'object', properties: { boxMin: xyz, boxMax: xyz } } } : t) });
    await prepare();
    const first = { ...part, geometryType: 'Rhino.Geometry.Brep', bboxValid:true, hidden:false, visible:true,
      min:[-30,0,0], max:[10,4,5], closed:true, volume:50 };
    const second = { ...first, id:'b1111111-1111-4111-8111-111111111111', min:[0,-7,0], max:[20,invalid ? -10 : 2,10] };
    const afterSnapshot = snapshot([first,second]), readback = { ...afterSnapshot, verified:true };
    const receipt = emptyDraftFailure();
    invoke.mockResolvedValueOnce({ ...receipt, emptyDraftUnchanged:false, beforeSnapshot:snapshot([first]), afterSnapshot,
      readback, checkpoint:{ ...receipt.checkpoint, readback }, result:{ content:[{type:'text',text:'ok'}] } });
    await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', {script:'add()'}, ctx('call-one'));
  };
  const viewArgs = async (args: object = framing, context = ctx('view')) => {
    invoke.mockResolvedValueOnce(picture);
    await executeOfficialRhinoTool(conversationId, 'canvas-one', tool, {...args}, context);
    return invoke.mock.calls[invoke.mock.calls.length - 1][1].request.args;
  };
  it('frames the entire verified draft including unchanged parts, keeping the requested view and explicit framing', async () => {
    await bindAssembly();
    expect(await viewArgs()).toEqual({...framing, boxMin:{x:-30,y:-7,z:0}, boxMax:{x:20,y:4,z:10}});
    expect(await viewArgs(camera)).toEqual(camera);
    expect(await viewArgs({selection:true})).toEqual({selection:true});
    expect(await viewArgs(framing, {...ctx(),userText:'请放大局部'})).toEqual(framing);
    expect(await viewArgs(framing, {...ctx(),messageId:'another'})).toEqual(framing);
    invoke.mockResolvedValueOnce({ outcome:'rejected',target });
    await expect(executeOfficialRhinoTool(conversationId,'canvas-one','rhino_native_run_python',{script:'edit()'},ctx('edit'))).rejects.toThrow();
    expect(await viewArgs()).toEqual(framing);
  });
  it.each([['Fit the bounding box only when zoom=box',false],['Capture',false],['Fit the bounding box',true]] as const)(
    'skips unsupported or invalid framing %s %s', async (description, invalid) => {
      await bindAssembly(description, invalid);
      expect(await viewArgs()).toEqual(framing);
    });
  it('retries a rejected auto box only once without changing the requested view', async () => {
    await bindAssembly();
    invoke.mockResolvedValueOnce(rejected);
    expect(await viewArgs()).toEqual(framing);
    expect(invoke.mock.calls[2][1].request.args.boxMin).toBeDefined();
    expect(await viewArgs()).toEqual(framing);
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  it('exposes only the xyz coordinate and keeps process, document and path fields private at both boundaries', async () => {
    const reserved = ['slot', 'slotId', 'slot_id', 'pid', 'port', 'documentId', 'processToken', 'routerPath', 'workingDirectory',
      'home', 'originSpawn', 'recoverEmptyDraft', 'repair', 'repairOf', 'path', 'filePath', 'savePath', 'outputPath'];
    const inputSchema = { type: 'object', properties: { target: { type: 'object' }, view: { type: 'string' },
      ...Object.fromEntries(reserved.map(key => [key, {type: 'string'}])) }, required: ['view', ...reserved] };
    invoke.mockResolvedValueOnce({ ...prepareResult(), tools: [
      { name: 'get_viewport_image', inputSchema, annotations: { readOnlyHint: true } },
      { name: 'set_camera', inputSchema },
      { name: 'run_python', inputSchema: { type: 'object', required: ['target', 'script'],
        properties: { target: {type: 'object'}, script: {type: 'string'} } } },
    ] });
    await prepare();
    const [viewport, setCamera, python] = getOfficialRhinoTools(conversationId);
    for (const offered of [viewport, setCamera]) {
      expect(offered.function.parameters).toMatchObject({ required: ['view'], properties: { target: {
        type: 'object', required: ['x', 'y', 'z'], additionalProperties: false,
        properties: { x: {type: 'number'}, y: {type: 'number'}, z: {type: 'number'} },
      } } });
      expect(Object.keys(offered.function.parameters.properties as object).sort()).toEqual(['target', 'view']);
      for (const key of reserved) {
        await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', offered.function.name,
          { ...camera, [key]: 'override' }, ctx())).rejects.toThrow('绑定');
      }
    }
    expect(python.function.parameters.required).toEqual(['script']);
    expect(python.function.parameters.properties).not.toHaveProperty('target');
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', python.function.name,
      { script: 'pass', target: camera.target }, ctx())).rejects.toThrow('绑定');
    expect(invoke).toHaveBeenCalledTimes(1);
    invoke.mockResolvedValueOnce(picture);
    await expect(capture()).resolves.toMatchObject({ viewportImageCount: 1, officialTarget: target });
    expect(invoke.mock.calls[1][1].request).toEqual({ action: 'call', name: 'get_viewport_image', callId: 'preview', args: camera });
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('rejects malformed coordinates and target routing objects before native dispatch', async () => {
    await bind();
    for (const point of [null, target, 'other', [0, 0, 0], {x:0,y:0}, {...camera.target, pid:1},
      {...camera.target, z:'1'}, {...camera.target, y:NaN}, {...camera.target, x:Infinity}]) {
      await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', tool, {target:point}, ctx()))
        .rejects.toThrow('RHINO_INVALID_CAMERA_TARGET');
    }
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it.each(['native', 'outer', 'wrapped', 'rpc'])('corrects a %s parameter error once without changing the requested view or target', async variant => {
    await bind();
    if (variant === 'native') invoke.mockRejectedValueOnce(new Error('Rhino 目标和保存路径只能由原生工作件绑定'));
    else if (variant === 'wrapped') invoke.mockResolvedValueOnce({ ...rejected,
      result: { content: [{ type: 'text', text: JSON.stringify(invalidParams) }] } });
    else if (variant === 'rpc') invoke.mockResolvedValueOnce({ ...rejected,
      result: { isError: true, error: { code: -32602 }, content: [] } });
    else invoke.mockResolvedValueOnce(rejected);
    invoke.mockResolvedValueOnce(picture);
    await expect(capture()).resolves.toMatchObject({ viewportImageCount: 1, officialTarget: target,
      viewportRetry: { reason: 'camera_arguments', usedDefaultFraming: true } });
    expect(invoke).toHaveBeenCalledTimes(3);
    const [, first, retry] = invoke.mock.calls;
    expect(first[1].request.args).toEqual(camera);
    expect(retry[1]).toEqual({ ...first[1], request: { ...first[1].request, callId: expect.any(String), args: framing } });
    expect(retry[1].request.callId).not.toBe(first[1].request.callId);
  });
  it('does not loop or replenish the correction budget for another call in the same turn', async () => {
    await bind();
    invoke.mockResolvedValue(rejected);
    await expect(capture()).rejects.toThrow('RHINO_VIEWPORT_RETRY_EXHAUSTED');
    expect(invoke).toHaveBeenCalledTimes(3);
    await expect(capture(ctx('next-image'))).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(4);
  });
  it('observes cancellation between the rejected request and the prospective retry', async () => {
    await bind();
    const controller = new AbortController();
    invoke.mockImplementationOnce(async () => { controller.abort(); return rejected; });
    await expect(capture({ ...ctx(), signal: controller.signal })).rejects.toMatchObject({name: 'AbortError'});
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['null receipt', null], ['missing receipt', undefined], ['missing binding', { ...rejected, target: undefined }],
    ['changed document', { ...rejected, target: { ...target, documentId: 43 } }],
    ['changed process', { ...rejected, target: { ...target, processToken: '638100000000000000' } }],
    ['unknown outcome', { ...rejected, outcome: 'unknown' }],
    ['native rejection', { ...rejected, outcome: 'rejected' }],
    ['unrelated error', { ...rejected, result: { isError: true, content: [{ type: 'text', text: 'No active viewport' }] } }],
  ])('does not retry after %s', async (_label, receipt) => {
    await bind();
    invoke.mockResolvedValueOnce(receipt);
    await expect(capture()).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('rechecks the document on the retry before accepting any pixels', async () => {
    await bind();
    invoke.mockResolvedValueOnce(rejected).mockResolvedValueOnce({ ...picture, target: { ...target, documentId: 43 } });
    await expect(capture()).rejects.toMatchObject({officialTargetMismatch: 'document'});
    expect(invoke).toHaveBeenCalledTimes(3);
  });
  it('honors an explicit request not to retry', async () => {
    await bind();
    invoke.mockResolvedValueOnce(rejected);
    await expect(capture({ ...ctx(), userText: '取一张透视图，失败就停' })).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('never retries scripts or write-capable tools even when their error resembles a camera argument error', async () => {
    invoke.mockResolvedValueOnce({ ...prepareResult(), tools: [rawTools[0], { ...rawTools[2], annotations: {readOnlyHint:false} }] });
    await prepare();
    invoke.mockResolvedValue(rejected);
    await expect(capture()).rejects.toThrow();
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python',
      {script: 'build()', zoom: 1}, ctx('write'))).rejects.toThrow();
    expect(invoke.mock.calls.map(([, payload]) => payload.request.name)).toEqual([undefined, 'get_viewport_image', 'run_python']);
  });
});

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
    const modelSettings = { units: 'Millimeters', absoluteTolerance: 0.01, angleToleranceDegrees: 1 };
    invoke.mockResolvedValueOnce({ outcome: 'completed', target, result: { modelSettings, content: [{ type: 'text', text: 'current state' }] } });
    const read = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_context', {}, ctx('read'));
    expect(read.modelSettings).toEqual(modelSettings);
    expect(invoke.mock.calls.filter(([, payload]) => payload.request.name === 'run_python')).toHaveLength(1);
  });
  it.each(['Rhino 保存文件大小无效', 'Rhino 草稿重读时，第 2 个对象（Brep）的几何与原文档不一致。'])(
    'keeps the checkpoint error %s and blocks repeated viewport calls locally after diagnostic reads', async message => {
    const extraReads = ['list_objects', 'get_selection', 'g1_search_components'].map(name => ({
      name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true },
    }));
    invoke.mockResolvedValueOnce({ ...prepareResult(), tools: [...rawTools, ...extraReads] });
    const turn = await prepare();
    const execute = (raw: string, id: string) => executeOfficialRhinoTool(conversationId, 'canvas-one',
      'rhino_native_' + raw, raw === 'run_python' ? { script: 'build()' } : {}, ctx(id));
    invoke.mockResolvedValueOnce({ outcome: 'unknown', mode: 'draft', target, toolOutcome: 'completed',
      beforeSnapshot: snapshot([]), afterSnapshot: snapshot([part]), error: { code: 'RHINO_CHECKPOINT_UNCONFIRMED', message } });
    await expect(execute('run_python', 'write')).rejects.toMatchObject({ message: 'RHINO_NATIVE_OUTCOME_UNCONFIRMED: ' + message });
    const read = (payload: object) => ({ outcome: 'completed', target, result: {
      content: [{ type: 'text', text: JSON.stringify({ payload }) }],
    } });
    invoke.mockResolvedValueOnce(read({ document: { objectCount: 2 } }))
      .mockResolvedValueOnce(read({ count: 1, objects: [{ id: part.id, name: 'private name' }], truncated: true }))
      .mockResolvedValueOnce(read({ selection: [] }));
    const current = await execute('get_context', 'context');
    expect(current.inspectionOnly).toContain('不再请求视口');
    await execute('list_objects', 'list');
    await execute('get_selection', 'selection');
    for (const [i, raw] of ['get_viewport_image', 'get_viewport_image', 'g1_search_components', 'run_python'].entries()) {
      const blocked = await execute(raw, 'blocked-' + i).catch(error => error);
      expect(blocked).toMatchObject({ dispatched: false, message: expect.stringContaining(message) });
      expect(blocked.message.startsWith('RHINO_NATIVE_OUTCOME_UNCONFIRMED')).toBe(raw === 'run_python');
      expect(blocked.message).toContain('检查时文档有 2 个对象');
      expect(blocked.message).toContain('写入前 0 个对象，写入后 1 个对象');
      expect(blocked.message).toContain('对象列表本页返回 1 项');
      expect(blocked.message).not.toContain('private name');
    }
    expect(invoke.mock.calls.map(([, call]) => call.request.name)).toEqual([undefined, 'run_python', 'get_context', 'list_objects', 'get_selection']);
    expect(turn.modelingInstruction).toContain('RHINO_NATIVE_OUTCOME_UNCONFIRMED');
  });
  it('omits untrusted checkpoint text and foreign or cached counts from local inspection summaries', async () => {
    invoke.mockResolvedValueOnce(prepareResult());
    await prepare();
    invoke.mockResolvedValueOnce({ outcome: 'unknown', mode: 'draft', target, toolOutcome: 'completed',
      beforeSnapshot: snapshot([]), afterSnapshot: { ...snapshot([part]), documentId: 99 },
      error: { code: 'RHINO_CHECKPOINT_UNCONFIRMED', message: 'private diagnostic' } });
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'x' }, ctx()))
      .rejects.toThrow('private diagnostic');
    for (const [id, documentId, reusedCompletedReceipt] of [['foreign', 99, false], ['cached', 42, true]] as const) {
      invoke.mockResolvedValueOnce({ outcome: 'completed', target, reusedCompletedReceipt, result: { content: [
        { type: 'text', text: JSON.stringify({ payload: { document: { documentId, objectCount: 4 } } }) },
      ] } });
      const observation = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_context', {}, ctx(id));
      expect(observation.inspectionOnly).toContain('3DM 保存校验未通过');
      expect(observation.inspectionOnly).not.toMatch(/private diagnostic|个对象/);
    }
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
  function layeredDraftFailure(message = "type object 'Brep' has no attribute 'CreateFromExtrusion'") {
    const failure = emptyDraftFailure();
    return { ...failure, emptyDraftUnchanged: undefined, emptyGeometryVerified: true, emptyGeometryLayerCount: 7,
      result: { content: [{ type: 'text', text: JSON.stringify({ payload: { error: 'Failed', message } }) }] },
      checkpoint: { ...failure.checkpoint, sourceState: { ...failure.checkpoint.sourceState, modifiedBefore: true, modifiedAfter: true } } };
  }
  const failedScript = 'rg.Brep.CreateFromExtrusion(c, v, True)';
  const correction = 'doc.Objects.AddExtrusion(rg.Extrusion.Create(c, h, True), attrs)';
  const nameError = "name 'Brep' is not defined";
  const nameScript = 'import System\nimport Rhino.Geometry as rg\ndoc = __rhino_doc__\nitems = [rg.Sphere(rg.Point3d.Origin, 5).ToBrep()]\nparts = System.Array[Brep](items)\ndoc.Objects.AddBrep(parts[0])';
  const rebind = async (admission: object = {}, identity: object = {}) => {
    invoke.mockResolvedValueOnce(prepareResult());
    (await prepare()).release();
    invoke.mockResolvedValueOnce({ ...prepareResult(), emptyRetryVersion: 1, hasExistingRevision: true, emptyRetryLayerCount: 7,
      context: { identity: { documentId: 42, pid: target.pid, processToken: target.processToken, objectCount: 0,
        documentPath: '', documentModified: true, ...identity } }, ...admission });
    return prepare({ mode: 'draft', useExistingWorkspace: true });
  };
  const executeScript = (script: string, id: string) =>
    executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script }, ctx(id));
  const readContext = (objectCount: number) => ({ target, outcome: 'completed', result: { content: [{ type: 'text',
    text: JSON.stringify({ payload: { document: { objectCount, layerCount: 7 } } }) }] } });
  it.each(['qualified', 'imported'] as const)('allows one %s fix for an undefined name after a verified layer-only resume', async method => {
    expect((await rebind()).hasExistingRevision).toBe(false);
    invoke.mockResolvedValueOnce(layeredDraftFailure(nameError));
    await expect(executeScript(nameScript, 'new-failure')).rejects.toMatchObject({
      geometryVerification: { emptyGeometryVerified: true, beforeObjectCount: 0, afterObjectCount: 0 },
      partialWriteEvidence: { toolCallId: 'new-failure', missingName: 'Brep', emptyGeometryLayerCount: 7 },
    });
    const changed = method === 'qualified' ? nameScript.replace('[Brep]', '[rg.Brep]') : 'from Rhino.Geometry import Brep\n' + nameScript;
    await expect(executeScript(changed, 'before-read')).rejects.toThrow(/核对/);
    invoke.mockResolvedValueOnce(readContext(0));
    await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_context', {}, ctx('check'));
    for (const script of [nameScript, nameScript + '\nfrom Rhino.Geometry import Brep',
      'from Rhino.Geometry import Brep as Other\n' + nameScript, '# from Rhino.Geometry import Brep\n' + nameScript,
      'doc.Layers.Add(layer)\n' + changed, 'doc.Objects.Delete(id)\n' + changed]) {
      await expect(executeScript(script, 'same-error')).rejects.toThrow();
    }
    expect(invoke).toHaveBeenCalledTimes(4);
    const readback = { verified: true, ...snapshot([part]) };
    invoke.mockResolvedValueOnce({ target, mode: 'draft', operationId: 'corrected', outcome: 'completed', toolOutcome: 'completed',
      emptyRetryVerified: true, emptyGeometryLayerCount: 7, beforeSnapshot: snapshot([]), afterSnapshot: snapshot([part]),
      readback, checkpoint: { target, mode: 'draft', outcome: 'completed', operationId: 'corrected:checkpoint', readback },
      result: { content: [{ type: 'text', text: 'Body created' }] } });
    await expect(executeScript(changed, 'fix')).resolves.toMatchObject({ emptyRetryOf: 'new-failure', emptyRetryVerified: true });
    expect(invoke.mock.calls[4][1].request).toMatchObject({ emptyRetryOf: 'new-failure', args: { script: changed } });
    invoke.mockResolvedValueOnce(readContext(1));
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_context', {}, ctx('verify')))
      .resolves.toMatchObject({ documentId: 42 });
  });
  it('rejects stale, nonempty, cross-document or unproven resumed drafts and unrelated name diagnostics', async () => {
    const cases: { admission?: object; identity?: object; script?: string; message?: string }[] = [
      { admission: { emptyRetryLayerCount: undefined } }, { admission: { emptyRetryLayerCount: 8 } },
      { admission: { emptyRetryVersion: undefined } }, { admission: { hasExistingRevision: false } },
      { identity: { documentId: 12 } }, { identity: { objectCount: 1 } }, { identity: { objectCount: undefined } },
      { identity: { processToken: '638123451234500000' } }, { identity: { pid: 1111 } },
      { identity: { documentPath: 'changed.3dm' } }, { identity: { documentModified: false } },
      { script: 'print("Brep") # Brep.Create()' }, { script: 'x = rg.Brep.Create()' },
      { script: 'from Rhino.Geometry import Brep\nx = Brep()' }, { message: "name 'Unknown' is not defined" },
      { message: nameError + ' timeout' }, { message: "name 'rg.Brep' is not defined" },
    ];
    for (const { admission, identity, script = nameScript, message = nameError } of cases) {
      conversationId = 'rebound-draft-' + ++sequence;
      await rebind(admission, identity);
      invoke.mockResolvedValueOnce(layeredDraftFailure(message));
      const error = await executeScript(script, 'new-failure').catch(e => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty('partialWriteEvidence.emptyGeometryVerified');
    }
  });
  it('requires the active empty geometry capability, verified checkpoint, and exact executable diagnostic', async () => {
    const failure = layeredDraftFailure();
    const bad: object[] = [
      { emptyGeometryVerified: undefined }, { emptyGeometryLayerCount: 0 }, { emptyDraftUnchanged: true },
      { outcome: 'completed', toolOutcome: 'unknown' }, { reusedCompletedReceipt: true }, { cancelled: true },
      { beforeSnapshot: snapshot([part]) }, { afterSnapshot: snapshot([part]) }, { readback: { ...failure.readback, objectCount: 1 } },
      { checkpoint: { ...failure.checkpoint, operationId: 'other' } },
      { checkpoint: { ...failure.checkpoint, target: { ...target, pid: 4444 } } },
      { checkpoint: { ...failure.checkpoint, sourceState: { ...failure.checkpoint.sourceState, modifiedAfter: false } } },
      { result: { ...failure.result, structuredContent: { error: 'other' } } },
      { result: { content: [...failure.result.content, ...failure.result.content] } },
    ];
    const cases = [
      ...bad.map(patch => ({ patch, script: failedScript, emptyRetryVersion: 1 })),
      { patch: {}, script: '# ' + failedScript, emptyRetryVersion: 1 },
      { patch: {}, script: 'rg.Box.CreateFromExtrusion(c, v, True)', emptyRetryVersion: 1 },
      { patch: {}, script: failedScript, emptyRetryVersion: undefined },
    ];
    for (const { patch, script, emptyRetryVersion } of cases) {
      conversationId = 'empty-verified-' + ++sequence;
      invoke.mockResolvedValueOnce({ ...prepareResult(), emptyRetryVersion })
        .mockResolvedValueOnce({ ...failure, ...patch });
      await prepare();
      const error = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script }, ctx()).catch(e => e);
      expect(error).not.toHaveProperty('geometryVerification.emptyGeometryVerified');
      expect(error).not.toHaveProperty('partialWriteEvidence.emptyGeometryVerified');
    }
  });
  it.each(['replay', 'layers', 'wrong-count', 'invalid-read', 'invalid-correction'] as const)(
    'prevents a blind retry after an empty geometry receipt (%s)', async scenario => {
      invoke.mockResolvedValueOnce({ ...prepareResult(), emptyRetryVersion: 1 }).mockResolvedValueOnce(layeredDraftFailure());
      await prepare();
      const run = (script: string, id: string) => executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script }, ctx(id));
      await expect(run(failedScript, 'original')).rejects.toMatchObject({ geometryVerification: { emptyGeometryVerified: true },
        partialWriteEvidence: { toolCallId: 'original', emptyGeometryLayerCount: 7 } });
      await expect(run(correction, 'before-read')).rejects.toThrow(/核对/);
      const payload = { document: { objectCount: scenario === 'wrong-count' ? 1 : 0, layerCount: scenario === 'layers' ? 8 : 7 } };
      invoke.mockResolvedValueOnce({ target, outcome: 'completed', result: { content: [{ type: 'text',
        text: scenario === 'invalid-read' ? 'no inventory' : JSON.stringify({ payload }) }] } });
      const read = executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_context', {}, ctx('read'));
      if (scenario === 'replay') {
        await read;
        for (const script of [failedScript, failedScript + '\n' + correction, 'doc.Layers.Add(layer)\n' + correction, 'doc.Objects.Delete(id)\n' + correction]) {
          await expect(run(script, 'retry')).rejects.toThrow();
        }
      } else if (scenario === 'invalid-correction') {
        await read;
        invoke.mockResolvedValueOnce({ target, outcome: 'completed', toolOutcome: 'completed', beforeSnapshot: snapshot([]),
          afterSnapshot: snapshot([part]), result: { content: [{ type: 'text', text: 'completed' }] } });
        await expect(run(correction, 'retry')).rejects.toThrow(/OUTCOME_UNCONFIRMED/);
        await expect(run(correction, 'second')).rejects.toThrow(/OUTCOME_UNCONFIRMED/);
      } else {
        await expect(read).rejects.toThrow(/OUTCOME_UNCONFIRMED/);
        await expect(run(correction, 'retry')).rejects.toThrow(/OUTCOME_UNCONFIRMED/);
      }
      expect(invoke).toHaveBeenCalledTimes(scenario === 'invalid-correction' ? 4 : 3);
    });

  function unchangedDraft(message: string) {
    const first = { ...part, geometryType: 'Rhino.Geometry.Brep', bboxValid: true, closed: true, volume: 50,
      min: [-30,0,0], max: [10,4,5] };
    const before = snapshot([first]), readback = { ...before, verified: true };
    const { checkpoint } = emptyDraftFailure();
    return { target, mode: 'draft', outcome: 'completed', toolOutcome: 'completed', operationId: 'call-one',
      beforeSnapshot: before, afterSnapshot: before, readback,
      checkpoint: { ...checkpoint, readback, sourceState: { ...checkpoint.sourceState, modifiedBefore: true, modifiedAfter: true } },
      result: { content: [{ type: 'text', text: JSON.stringify({ payload: { error: 'Failed', message } }) }] } };
  }
  it('keeps the measured Rhino 9 curved solid discrepancy diagnostic separate from repair authority', async () => {
    const message = "'NurbsSurface' object has no attribute 'DuplicateSurface'";
    const failure = unchangedDraft(message);
    const shell = { ...part, geometryType: 'Rhino.Geometry.Brep', bboxValid: true, name: 'shell',
      min: [-80,-82.40522,0], max: [80,68.75,71.050453], volume: 641028.35892 };
    const live = { ...snapshot([shell]), objects: [shell], tolerance: 0.001 };
    const read = { ...live, verified: true, publishedVerified: true, objects: [{
      ...shell, type: 'Brep', closed: true, volume: 641028.3589199103, max: [80,68.75,71.05055242989948] }] };
    const original = { ...failure, beforeSnapshot: live, afterSnapshot: structuredClone(live),
      readback: read, checkpoint: { ...failure.checkpoint, readback: structuredClone(read) } };
    const run = async (patch?: (r: typeof original) => void) => {
      const reply = structuredClone(original);
      patch?.(reply);
      conversationId = 'curved-shell-' + ++sequence;
      invoke.mockResolvedValueOnce({ ...prepareResult(), partialRepairVersion: 1 }).mockResolvedValueOnce(reply);
      await prepare();
      return executeScript('s.ToNurbsSurface().DuplicateSurface()', 'failed').catch(e => e);
    };
    const error = await run();
    expect(error).toMatchObject({ message: expect.stringContaining('DuplicateSurface'),
      draftBoundsCheck: { absoluteTolerance: 0.001, comparisonTolerance: 0.001, maxBoundsDelta: expect.closeTo(0.00009942989948, 10) },
      geometryVerification: { status: 'no_geometry_change', unchangedDraftTarget: target, writeFailed: true } });
    for (const patch of [
      (r: typeof original) => { r.readback.objects[0].volume += 1; },
      (r: typeof original) => { r.readback.publishedVerified = false; },
      (r: typeof original) => { r.beforeSnapshot.tolerance = r.afterSnapshot.tolerance = 0.00001; },
      (r: typeof original) => { r.afterSnapshot.objects[0].max[2] += 0.00001; },
      (r: typeof original) => { r.beforeSnapshot.tolerance = r.afterSnapshot.tolerance = 0.05; r.checkpoint.readback.objects[0].max[2] += 0.002; },
    ]) expect(await run(patch)).not.toHaveProperty('geometryVerification.unchangedDraftTarget');
  });
  function mixedDraft() {
    const base = unchangedDraft('list index out of range');
    const inventory = ['NurbsCurve', 'Brep', 'NurbsSurface', 'Mesh', 'SubD'].map((type, i) => ({
      id: 'a1111111-1111-4111-8111-11111111111' + i, type, name: 'part-' + i, valid: true,
      closed: type === 'Brep' ? false : null, volume: null, min: [0, 0, 0], max: [5.0000001, 10, i],
    }));
    const objects = inventory.map(({ id, name, type, valid, min }, i) => ({
      id, name, valid, min, max: [5, 10, i], bboxValid: true, hidden: false, visible: true,
      geometryType: 'Rhino.Geometry.' + type, fingerprint: 'geometry-' + i,
      ...(i === 0 ? { isCurve: true } : { isValid: true, isSolid: false }),
    }));
    const readback = { units: 'Millimeters', verified: true, objectCount: objects.length, objects: inventory };
    return { ...base, beforeSnapshot: snapshot(objects), afterSnapshot: snapshot([...objects].reverse()),
      readback, checkpoint: { ...base.checkpoint, readback: structuredClone(readback) } };
  }
  const liveTarget = { ...target, owned: false };
  function unchangedLive(message = 'Custom evaluator returned an unexpected value') {
    const { beforeSnapshot, afterSnapshot, readback, checkpoint, operationId } = structuredClone(mixedDraft());
    return { target: liveTarget, mode: 'live', outcome: 'completed', toolOutcome: 'completed', operationId,
      beforeSnapshot, afterSnapshot, readback, checkpoint: { ...checkpoint, mode: 'live', target: liveTarget },
      result: { content: [{ type: 'text', text: JSON.stringify({ payload: { error: 'Failed', message } }) }] } };
  }
  async function runLiveFailure(reply: object, cancel = false, language = 'python') {
    conversationId = 'live-proof-' + ++sequence;
    const controller = new AbortController();
    const tools = [...rawTools, { ...rawTools[0], name: 'run_csharp' }];
    invoke.mockResolvedValueOnce({ ...prepareResult(), mode: 'live', target: liveTarget, tools })
      .mockImplementationOnce(async () => {
        if (cancel) controller.abort();
        return reply;
      });
    await prepare({ mode: 'live' });
    return executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_' + language,
      { script: 'inspect()' }, { ...ctx('inspect'), signal: controller.signal }).catch(error => error);
  }
  it.each(['python', 'csharp'])('preserves live %s geometry evidence for a short official error without a traceback', async language => {
    const failure = unchangedLive(language === 'python' ? "'Curve' object has no attribute 'Measure'" : undefined);
    const error = await runLiveFailure(failure, false, language);
    expect(error).toMatchObject({ name: 'RhinoDocumentGeometryWriteError', geometryVerification: {
      status: 'no_geometry_change', unchangedLiveTarget: liveTarget, documentChanged: false, documentId: liveTarget.documentId,
      unchangedCount: failure.beforeSnapshot.objectCount, writeFailed: true, documentWriteWasDispatched: true } });
    expect(error).not.toHaveProperty('geometryVerification.unchangedDraftTarget');
    expect(error).not.toHaveProperty('partialWriteEvidence');
    const failed = { ...pythonCall('inspect', error), toolName: 'rhino_native_run_' + language,
      argumentsJson: JSON.stringify({ script: 'inspect()' }) };
    const direct = { ...pythonCall('fix'), argumentsJson: JSON.stringify({ script: 'correct_geometry()' }) };
    const turn = { ...failureTurn([failed, direct]), fullAccess: true };
    expect(guardDshRhinoTool(turn, direct).allow).toBe(true);
    expect(guardDshRhinoTool({ ...turn, fullAccess: false }, direct).allow).toBe(false);
    expect(guardDshRhinoTool({ ...turn, userText: '只检查模型，不要修改' }, direct).allow).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('keeps live probe evidence independent of any owned draft and retains partial changes separately', async () => {
    const live = { ...unchangedLive(), checkpoint: undefined, readback: undefined };
    expect(await runLiveFailure(live)).toMatchObject({ geometryVerification: { unchangedLiveTarget: liveTarget } });
    const changed = structuredClone(live.afterSnapshot);
    changed.objects[0] = { ...changed.objects[0], fingerprint: 'changed' };
    const partial = await runLiveFailure({ ...live, afterSnapshot: changed });
    expect(partial).toMatchObject({ partialWriteEvidence: { changedCount: 1, documentId: 42 } });
    expect(partial).not.toHaveProperty('geometryVerification');
    conversationId = 'unverified-draft-' + ++sequence;
    invoke.mockResolvedValueOnce({ ...prepareResult(), partialRepairVersion: 1 })
      .mockResolvedValueOnce({ ...live, target, mode: 'draft' });
    await prepare();
    await expect(executeScript('inspect()', 'fail')).rejects.not.toHaveProperty('geometryVerification');
  });
  it('does not turn conflicting, incomplete or ambiguous live probes into an unchanged model', async () => {
    const r = unchangedLive(), after = r.afterSnapshot, first = after.objects[0];
    const altered = (changes: object) => ({ ...after, objects: [{ ...first, ...changes }, ...after.objects.slice(1)] });
    for (const patch of [
      { mode: 'draft' }, { target: { ...liveTarget, pid: target.pid + 1 } }, { outcome: 'unknown' },
      { toolOutcome: 'unknown' }, { operationId: '' }, { cancelled: true }, { resultOmitted: true }, { writeBlocked: true },
      { inspectionFailed: true }, { reusedCompletedReceipt: true }, { outcomeUnknown: true }, { error: 'timeout' },
      { beforeSnapshot: undefined }, { afterSnapshot: { ...after, documentId: 71 } }, { afterSnapshot: { ...after, truncated: true } },
      { afterSnapshot: { ...after, objectCount: 1 } }, { afterSnapshot: { ...after, units: 'Inches' } },
      { afterSnapshot: { ...after, tolerance: 0.02 } }, { afterSnapshot: altered({ hidden: true }) },
      { afterSnapshot: altered(after.objects[1]) }, { afterSnapshot: altered({ min: [1,2,3] }) },
      { beforeSnapshot: altered({ fingerprint: ' ' }), afterSnapshot: altered({ fingerprint: ' ' }) },
      { checkpoint: { ...r.checkpoint, target } }, { checkpoint: { ...r.checkpoint, outcome: 'unknown' } },
      { checkpoint: { ...r.checkpoint, checkpointFailed: true } }, { readback: { ...r.readback, verified: false } },
      { result: unchangedLive('connection lost').result }, { result: { ...r.result, structuredContent: { error: 'timeout' } } },
      { result: { content: [...r.result.content, { type: 'text', text: 'extra' }] } },
    ]) {
      const error = await runLiveFailure({ ...r, ...patch });
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty('geometryVerification');
    }
    expect(await runLiveFailure(r, true)).not.toHaveProperty('geometryVerification');
  });
  it('accepts a fresh inspection of unchanged curves, open Breps, surfaces, meshes and SubD without assuming solid volume', async () => {
    const failure = mixedDraft();
    invoke.mockResolvedValueOnce({ ...prepareResult(), partialRepairVersion: 1 })
      .mockResolvedValueOnce(failure).mockResolvedValueOnce(readContext(failure.readback.objectCount));
    await prepare();
    const error = await executeScript('build()', 'initial').catch(e => e);
    expect(error).toMatchObject({ geometryVerification: {
      unchangedDraftTarget: target, status: 'no_geometry_change', writeFailed: true, unchangedCount: 5 } });
    const failed = pythonCall('initial', error);
    const toolName = 'rhino_native_get_context';
    const result = await executeOfficialRhinoTool(conversationId, 'canvas-one', toolName, {}, ctx('check'));
    const read = { ...pythonCall('check'), status: 'completed' as const, toolName, argumentsJson: '{}', resultJson: JSON.stringify(result) };
    const fix = { ...pythonCall('fix'), argumentsJson: JSON.stringify({ script: 'changed_build()' }) };
    const scope = (calls: ChatToolCall[]) => ({ ...failureTurn(calls), fullAccess: true, resumedRevisionId: 'draft' });
    expect(guardDshRhinoTool(scope([failed, fix]), fix).allow).toBe(true);
    expect(guardDshRhinoTool(scope([failed, read, fix]), fix).allow).toBe(true);
    expect(assessDshRhinoFinal(scope([failed, read])).canClaimCompleted).toBe(false);
  });
  it('allows optional partial pages after native proof but rejects contradictory inventories', async () => {
    const failure = mixedDraft(), list = 'rhino_native_list_objects';
    invoke.mockResolvedValueOnce({ ...prepareResult(), partialRepairVersion:1, tools:[...rawTools,
      {name:'list_objects', inputSchema:{type:'object'}, annotations:{readOnlyHint:true}}] })
      .mockResolvedValueOnce(failure).mockResolvedValueOnce(readContext(5));
    await prepare();
    const failed = pythonCall('first', await executeScript('build()', 'first').catch(e => e));
    const toolName = 'rhino_native_get_context';
    const context = await executeOfficialRhinoTool(conversationId, 'canvas-one', toolName, {}, ctx('check'));
    const read = { ...pythonCall('check'), status:'completed' as const, toolName, argumentsJson:'{}', resultJson:JSON.stringify(context) };
    const objects = failure.readback.objects.map(({id}) => ({id}));
    const page = (options:object = {}, overrides:object = {}, binding:object = {}) => ({
      ...read, id:'page', toolName:list, argumentsJson:JSON.stringify({limit:200,includeHidden:true,includeLocked:true,...options}),
      resultJson:JSON.stringify({ ...context, ...binding, content:JSON.stringify({payload:{objects,count:5,truncated:false,...overrides}}) }),
    });
    const fix = { ...pythonCall('fix'), argumentsJson: JSON.stringify({script:'corrected()'}) };
    const scope = (calls: ChatToolCall[]) => ({ ...failureTurn([failed,...calls]), fullAccess:true, resumedRevisionId:'draft' });
    const canFix = (...calls: ChatToolCall[]) => guardDshRhinoTool(scope([...calls,fix]),fix).allow;
    expect(guardDshRhinoTool(scope([page(),fix]),fix)).toMatchObject({allow:true});
    for (const limited of [page({limit:2}), page({includeHidden:false}), page({offset:1}), page({layer:'a'}),
      page({}, {truncated:true,objects:objects.slice(0,2),count:2})]) {
      expect(canFix(limited)).toBe(true);
      expect(dshRhinoTerminalRecoveryIssue(scope([limited]))).toBeUndefined();
      expect(pendingRhinoModelRepair(scope([limited]))?.nextTools).toContain(fix.toolName);
      expect(assessDshRhinoFinal(scope([limited])).canClaimCompleted).toBe(false);
      expect(canFix(limited,read)).toBe(true);
    }
    for (const inconsistent of [page({},{count:4}), page({}, {totalCount:6}), page({}, {objects:objects.slice(1)}),
      page({}, {objects:objects.map(() => objects[0])}), page({}, {}, {officialTarget:{...target,pid:5678}})]) {
      expect(canFix(inconsistent)).toBe(false);
      expect(canFix(inconsistent,read)).toBe(false);
    }
  });
  it('rejects incomplete or inconsistent mixed inventories and changed snapshots', async () => {
    const patches: ((r: ReturnType<typeof mixedDraft>) => void)[] = [
      r => { r.readback.objects[0].type = 'Mesh'; },
      r => { r.checkpoint.readback.objects[0].valid = false; },
      r => { r.checkpoint.readback.objects[0].id = r.readback.objects[1].id; },
      r => { r.readback.objects[0].name = 'unrelated'; },
      r => { r.readback.objects[0].max = [50, 10, 0]; },
      r => { r.checkpoint.readback.objects[1].closed = true; },
      r => { r.checkpoint.readback.units = 'Meters'; },
      r => { r.beforeSnapshot.objects[0] = { ...r.beforeSnapshot.objects[0], fingerprint: 'changed' }; },
      r => { r.beforeSnapshot.objects[0] = { ...r.beforeSnapshot.objects[0], hidden: true }; },
      r => { Object.assign(r.beforeSnapshot.objects[0], { fingerprint: '' }); },
      r => { Object.assign(r.beforeSnapshot.objects[3], { isValid: false }); },
      r => { Object.assign(r.beforeSnapshot.objects[1], { bboxValid: false }); },
      r => { r.checkpoint.sourceState.processToken = '638000000000000015'; },
    ];
    for (const patch of patches) {
      const failure = mixedDraft();
      patch(failure);
      conversationId = 'negative-mixed-' + ++sequence;
      invoke.mockResolvedValueOnce({ ...prepareResult(), partialRepairVersion: 1 }).mockResolvedValueOnce(failure);
      await prepare();
      const error = await executeScript('build()', 'failed').catch(e => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty('geometryVerification.unchangedDraftTarget');
    }
  });
  it('reports partially written geometry to the model without assuming completion or replaying the script', async () => {
    const failure = mixedDraft();
    invoke.mockResolvedValueOnce({ ...prepareResult(), partialRepairVersion: 1 }).mockResolvedValueOnce({
      ...failure, beforeSnapshot: snapshot([]), result: { ...failure.result, isError: true },
    });
    await prepare();
    const error = await executeScript('build()', 'partial').catch(e => e);
    expect(error).toMatchObject({ partialWriteEvidence: { addedCount: 5 } });
    expect(error).not.toHaveProperty('geometryVerification.unchangedDraftTarget');
    const failed = pythonCall('partial', error);
    const scope = { ...failureTurn([failed]), fullAccess: true };
    expect(pendingRhinoModelRepair(scope)).toMatchObject({ automatic: true, instruction: expect.stringContaining('新增 5 个') });
    expect(assessDshRhinoFinal(scope).canClaimCompleted).toBe(false);
    const retry = pythonCall('retry');
    expect(guardDshRhinoTool({ ...scope, calls: [failed, retry] }, retry).allow).toBe(false);
    const changed = { ...retry, argumentsJson: JSON.stringify({ script: 'adapt()' }) };
    expect(guardDshRhinoTool({ ...scope, calls: [failed, changed] }, changed).allow).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('allows model-led recovery without a snapshot but needs a verified changed write and a fresh read to finish', async () => {
    const draft = unchangedDraft('');
    invoke.mockResolvedValueOnce({ ...prepareResult(), partialRepairVersion: 1 })
      .mockResolvedValueOnce({ ...draft, afterSnapshot: undefined });
    await prepare();
    const error = await executeScript('build()', 'initial').catch(e => e);
    expect(error).not.toHaveProperty('geometryVerification');
    expect(error).toMatchObject({ terminalScriptFailure: { target, toolCallId: 'initial', documentState: 'unverified' } });
    const failed = pythonCall('initial', error);
    const scope = (calls: ChatToolCall[]) => ({ ...failureTurn(calls), fullAccess: true });
    const candidate = { ...pythonCall('retry'), argumentsJson: JSON.stringify({ script: 'adapt()' }) };
    const turn = scope([failed, candidate]);
    expect(pendingRhinoModelRepair(scope([failed]))).toMatchObject({ automatic: true, instruction: expect.stringContaining('尚未核实') });
    expect(guardDshRhinoTool(turn, candidate).allow).toBe(true);
    for (const patch of [{ fullAccess: false }, { officialDocumentId: 43 }, { userText: '只检查模型，不要修改' },
      { calls: [pythonCall('other', error), candidate] }, { calls: [pythonCall('initial', { ...error, outcomeUnknown: true }), candidate] }])
      expect(guardDshRhinoTool({ ...turn, ...patch }, candidate).allow).toBe(false);
    expect(assessDshRhinoFinal(scope([failed])).canClaimCompleted).toBe(false);
    invoke.mockResolvedValueOnce({ ...draft, afterSnapshot: snapshot([{ ...part, fingerprint: 'new' }]),
      result: { content: [{ type: 'text', text: 'fixed' }] } }).mockResolvedValueOnce(readContext(1));
    const result = await executeScript('adapt()', 'retry');
    const corrected = { ...candidate, status: 'completed' as const, resultJson: JSON.stringify(result) };
    expect(assessDshRhinoFinal(scope([failed, corrected])).canClaimCompleted).toBe(false);
    const toolName = 'rhino_native_get_context';
    const read = await executeOfficialRhinoTool(conversationId, 'canvas-one', toolName, {}, ctx('check'));
    const inventory = { ...corrected, id: 'check', toolName, argumentsJson: '{}', resultJson: JSON.stringify(read) };
    const done = scope([failed, corrected, inventory]);
    expect(hasVerifiedRhinoScriptRepair(done, failed.id)).toBe(true);
    expect(assessDshRhinoFinal(done).canClaimCompleted).toBe(true);
  });
  it.each([
    ['', '没有附上异常说明'],
    ['Missing front sample 6.900 74.000', '采样未命中'],
    ['AssertionError: client-specific seam continuity', '分步检查'],
    ['list index out of range', '超出范围'],
    ['Rhino.DocObjects.ObjectAttributes value cannot be converted to System.Boolean in method Boolean Replace(System.Guid, Rhino.Geometry.Brep, Boolean)', 'ModifyAttributes'],
  ])('allows a changed correction after verifying the reopened draft for %s', async (message, hint) => {
    const failure = unchangedDraft(message);
    invoke.mockResolvedValueOnce({ ...prepareResult(), partialRepairVersion: 1 }).mockResolvedValueOnce(failure);
    await prepare();
    const execute = (script: string, id: string) => executeOfficialRhinoTool(conversationId, 'canvas-one',
      'rhino_native_run_python', { script }, ctx(id));
    const error = await execute('build()', 'initial').catch(e => e);
    expect(error).toMatchObject({ message: expect.stringContaining(hint), geometryVerification: {
      unchangedDraftTarget: target, status: 'no_geometry_change', writeFailed: true, unchangedCount: 1 } });
    const failed = pythonCall('initial', error);
    const candidate = { ...pythonCall('retry'), argumentsJson: JSON.stringify({ script: 'fix()' }) };
    const scope = (calls: ChatToolCall[]) => ({ ...failureTurn(calls), fullAccess: true, resumedRevisionId: 'draft' });
    const guard = (calls: ChatToolCall[], fullAccess = true) =>
      guardDshRhinoTool({ ...scope([...calls, candidate]), fullAccess }, candidate).allow;
    expect(guard([failed])).toBe(true);
    expect(guard([failed], false)).toBe(false);
    const initialReceipt = JSON.parse(failed.resultJson!);
    for (const flag of ['outcomeUnknown', 'cancelled', 'resultOmitted', 'reusedCompletedReceipt', 'officialTargetMismatch']) {
      const invalid = { ...failed, resultJson: JSON.stringify({ ...initialReceipt, [flag]: true }) };
      expect(guard([invalid]), flag).toBe(false);
    }
    const inspect = async (id: string): Promise<ChatToolCall> => {
      const toolName = 'rhino_native_get_context';
      invoke.mockResolvedValueOnce(readContext(1));
      const result = await executeOfficialRhinoTool(conversationId, 'canvas-one', toolName, {}, ctx(id));
      return { ...pythonCall(id), toolName, argumentsJson: '{}', status: 'completed', resultJson: JSON.stringify(result) };
    };
    const inventory = await inspect('inspection');
    const checked = [failed, inventory];
    expect(guard(checked, false)).toBe(false);
    expect(guard([failed, { ...inventory, resultJson: inventory.resultJson!.replace(target.processToken, '638000000000000001') }])).toBe(false);
    expect(guard(checked)).toBe(true);
    expect(pendingRhinoModelRepair(scope(checked))?.instruction).toContain(hint);
    const replay = pythonCall('replay');
    expect(guardDshRhinoTool(scope([...checked, replay]), replay).allow).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(3);
    invoke.mockResolvedValueOnce({ ...failure, afterSnapshot: snapshot([{ ...part, fingerprint: 'shape-two' }]),
      result: { content: [{ type: 'text', text: 'fixed' }] } });
    const fixed = await execute('fix()', 'retry');
    const corrected = { ...candidate, status: 'completed' as const, resultJson: JSON.stringify(fixed) };
    const reread = await inspect('verify');
    for (const history of [[failed], checked]) {
      const repaired = [...history, corrected];
      expect(pendingRhinoModelRepair(scope(history))).toMatchObject({ failedCallId: failed.id, nextTools: [candidate.toolName] });
      expect(pendingRhinoModelRepair(scope(repaired))).toMatchObject({ nextTools: ['rhino_native_get_context'], automatic: true });
      expect(assessDshRhinoFinal(scope(repaired)).canClaimCompleted).toBe(false);
      const stale = { ...reread, resultJson: reread.resultJson!.replace(target.processToken, '638000000000000001') };
      expect(assessDshRhinoFinal(scope([...repaired, stale])).canClaimCompleted).toBe(false);
      expect(pendingRhinoModelRepair(scope([...repaired, reread]))).toBeUndefined();
      expect(assessDshRhinoFinal(scope([...repaired, reread]))).toMatchObject({ canClaimCompleted: true });
    }
    // Existing conversations can still contain the older mandatory inspection guard.
    const skipped = { ...candidate, id: 'before-inspection', status: 'error' as const,
      resultJson: JSON.stringify({ kind: 'dsh_rhino_guard', dispatched: false, awaitingDraftReadFor: failed.id }) };
    expect(assessDshRhinoFinal(scope([failed, skipped, inventory])).canClaimCompleted).toBe(false);
    expect(assessDshRhinoFinal(scope([failed, skipped, inventory, corrected, reread])).canClaimCompleted).toBe(true);
  });
  it.each(['rhino_native_run_python', 'rhino_native_run_csharp'])('checks for a caught failure with no geometry change in %s', async toolName => {
    const text = JSON.stringify({ payload: { stdout: 'validation stopped at section 3' } });
    const unchanged = { ...unchangedDraft(''), result: { content: [{ type: 'text', text }] } };
    const tools = [...rawTools, { ...rawTools[0], name: 'run_csharp' }];
    invoke.mockResolvedValueOnce({ ...prepareResult(), tools, partialRepairVersion: 1 })
      .mockResolvedValueOnce(unchanged).mockResolvedValueOnce(readContext(1));
    await prepare();
    const args = { script: toolName.endsWith('python') ? 'if ready: doc.Objects.AddMesh(m)' : 'if(ready) doc.Objects.AddMesh(m);' };
    const result = await executeOfficialRhinoTool(conversationId, 'canvas-one', toolName, args, ctx('attempt'));
    expect(result).toMatchObject({ content: text, geometryVerification: {
      status: 'no_geometry_change', attemptedMutationUnchanged: true, unchangedDraftTarget: target } });
    const failed: ChatToolCall = { ...pythonCall('attempt'), toolName, argumentsJson: JSON.stringify(args),
      status: 'completed', resultJson: JSON.stringify(result) };
    const inspection = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_context', {}, ctx('read'));
    const read: ChatToolCall = { ...pythonCall('read'), toolName: 'rhino_native_get_context',
      argumentsJson: '{}', status: 'completed', resultJson: JSON.stringify(inspection) };
    const scope = (calls: ChatToolCall[]) => ({ ...failureTurn(calls), fullAccess: true });
    const edit = { ...pythonCall('correction'), argumentsJson: JSON.stringify({ script: 'doc.Objects.AddMesh(fixed)' }) };
    expect(guardDshRhinoTool(scope([failed, edit]), edit).allow).toBe(true);
    expect(pendingRhinoModelRepair(scope([failed, read]))?.instruction).toContain('脚本输出');
    expect(guardDshRhinoTool(scope([failed, read, edit]), edit).allow).toBe(true);
    expect(assessDshRhinoFinal(scope([failed, read])).canClaimCompleted).toBe(false);
    const early: ChatToolCall = { ...edit, id: 'local', status: 'error', argumentsJson: JSON.stringify({ script: 'invalid()' }),
      resultJson: JSON.stringify({ kind: 'rhino_native_script_preflight', dispatched: false, toolName: edit.toolName,
        correctionTool: edit.toolName, documentChanged: false, scriptExecuted: false, error: 'invalid arguments' }) };
    expect(guardDshRhinoTool(scope([failed, read, early, edit]), edit).allow).toBe(true);
    const fixed: ChatToolCall = { ...edit, status: 'completed', resultJson: JSON.stringify({ ...result,
      geometryVerification: { ...result.geometryVerification as object, status: 'passed', documentChanged: true,
        attemptedMutationUnchanged: undefined, unchangedDraftTarget: undefined, changedCount: 1, unchangedCount: 0 } }) };
    expect(hasVerifiedRhinoScriptRepair(scope([failed, read, fixed]), failed.id)).toBe(false);
    expect(hasVerifiedRhinoScriptRepair(scope([failed, read, fixed, { ...read, id: 'verify' }]), failed.id)).toBe(true);
    invoke.mockResolvedValueOnce({ ...unchanged, checkpoint: undefined });
    const weak = await executeOfficialRhinoTool(conversationId, 'canvas-one', toolName, args, ctx('weak'));
    expect(weak).not.toHaveProperty('geometryVerification.attemptedMutationUnchanged');
    invoke.mockResolvedValueOnce({ ...unchanged, result: { ...unchanged.result, structuredContent: { isError: true } } });
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', toolName, args, ctx('invalid'))).rejects.toThrow();
  });
  it('does not infer an unchanged draft from counts, mixed results, cancellation or an unverified checkpoint', async () => {
    const failure = unchangedDraft('Missing front sample 6.900 74.000');
    for (const patch of [
      { beforeSnapshot: snapshot([{ ...part, fingerprint: 'other' }]) }, { cancelled: true }, { writeBlocked: true },
      { result: { ...failure.result, structuredContent: { error: 'timeout' } } },
      { checkpoint: { ...failure.checkpoint, target: { ...target, pid: 8888 } } },
      { readback: { ...failure.readback, verified: false } }, { reusedCompletedReceipt: true },
      { beforeSnapshot: { ...failure.beforeSnapshot, units: 'Meters' } },
      unchangedDraft('Missing front sample 6.900 74.000 token=private'),
    ]) {
      conversationId = 'negative-draft-' + ++sequence;
      invoke.mockResolvedValueOnce({ ...prepareResult(), partialRepairVersion: 1 }).mockResolvedValueOnce({ ...failure, ...patch });
      await prepare();
      const error = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python',
        { script: 'build()' }, ctx()).catch(e => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty('geometryVerification.unchangedDraftTarget');
      expect(String(error)).not.toContain('private');
    }
  });
  it.each([
    [{ geometry: { operation: 'loft', sections: [] } }, 'script'],
    [{ geometry: { operation: 'cylinder', height: 4 } }, 'script'],
    [{ geometry: { operation: 'box', size: [3,1,4] } }, 'script'],
    [{ geometry: { operation: 'extrude' }, script: 'build()' }, 'script'],
    [{ inspectMethods: ['NotAnExpression()'] }, 'inspectMethods'],
  ] as const)('keeps a locally rejected input separate from the pending edit (%j)', async (args, hint) => {
    invoke.mockResolvedValueOnce(prepareResult()).mockResolvedValueOnce(emptyDraftFailure()).mockResolvedValueOnce(readContext(0));
    await prepare();
    const failed = pythonCall('trial', await executeScript('build()', 'trial').catch(e => e));
    const toolName = 'rhino_native_get_context';
    const result = await executeOfficialRhinoTool(conversationId, 'canvas-one', toolName, {}, ctx('inspect'));
    const read = { ...pythonCall('inspect'), status: 'completed' as const, toolName, argumentsJson: '{}', resultJson: JSON.stringify(result) };
    const tool = { name: failed.toolName, rawName: 'run_python', targetMode: 'draft', transport: 'official-mcp', description: '',
      readOnly: false, destructive: false, inputSchema: { properties: { script: {type: 'string'} }, required:['script'] } } as const;
    let rejection;
    try { resolveRhinoInputs(tool, args); }
    catch (error) { rejection = rhinoArgumentRejection(tool, error as Error); }
    expect(rejection).toMatchObject({ dispatched: false, scriptExecuted: false, documentChanged: false, error: expect.stringContaining(hint) });
    const rejected = { ...pythonCall('input'), argumentsJson: JSON.stringify(args), status: 'error' as const, resultJson: JSON.stringify(rejection) };
    const checked = [failed, read, rejected];
    const scope = (calls: ChatToolCall[]) => ({ ...failureTurn(calls), fullAccess: true });
    const fixed = { ...pythonCall('fix'), argumentsJson: JSON.stringify({ script: 'rebuild()' }) };
    const replay = { ...pythonCall('repeat'), argumentsJson: rejected.argumentsJson };
    expect(dshRhinoTerminalRecoveryIssue(scope(checked))).toBeUndefined();
    expect(pendingRhinoModelRepair(scope(checked))).toMatchObject({ automatic: true, instruction: expect.stringContaining(hint) });
    expect(guardDshRhinoTool(scope([...checked, fixed]), fixed).allow).toBe(true);
    expect(guardDshRhinoTool(scope([...checked, replay]), replay).allow).toBe(false);
    expect(assessDshRhinoFinal(scope(checked)).canClaimCompleted).toBe(false);
    expect(guardDshRhinoTool(scope([failed, rejected, fixed]), fixed).allow).toBe(true);
    for (const flag of ['dispatched','scriptExecuted','documentChanged','cancelled','outcomeUnknown']) {
      const unsafe = { ...rejected, resultJson: JSON.stringify({ ...rejection, [flag]: true }) };
      expect(guardDshRhinoTool(scope([failed, read, unsafe, fixed]), fixed).allow).toBe(false);
    }
    expect(invoke).toHaveBeenCalledTimes(3);
  });
  it('distinguishes an official C# Failed payload from a successful probe that prints an error example', async () => {
    const toolName = 'rhino_native_run_csharp';
    const tools = [...rawTools, { ...rawTools[0], name: 'run_csharp' }];
    const envelope = (payload: object) => ({ ...emptyDraftFailure(),
      result: { content: [{ type: 'text', text: JSON.stringify({ payload }) }] } });
    const failure = { error: 'Failed', message: 'Compile Error' };
    invoke.mockResolvedValueOnce({ ...prepareResult(), tools })
      .mockResolvedValueOnce(envelope({ stdout: JSON.stringify(failure) }))
      .mockResolvedValueOnce(envelope(failure)).mockResolvedValueOnce(readContext(0));
    await prepare();
    const run = (id: string, script: string) => executeOfficialRhinoTool(conversationId, 'canvas-one', toolName, { script }, ctx(id));
    await expect(run('example', 'Print(example);')).resolves.toMatchObject({ geometryVerification: { status: 'no_geometry_change' } });
    const error = await run('trial', 'Trial();').catch(e => e);
    expect(error).toMatchObject({ message: expect.stringContaining('编译失败'),
      geometryVerification: { verifiedEmptyDraft: true, unchangedDraftTarget: target } });
    const failed = { ...pythonCall('trial', error), toolName, argumentsJson: JSON.stringify({ script: 'Trial();' }) };
    const fix = { ...pythonCall('fix'), toolName, argumentsJson: JSON.stringify({ script: 'FixProfile();' }) };
    const result = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_context', {}, ctx('read'));
    const read: ChatToolCall = { ...pythonCall('read'), status: 'completed', toolName: 'rhino_native_get_context',
      argumentsJson: '{}', resultJson: JSON.stringify(result) };
    const checked = { ...failureTurn([failed, read]), fullAccess: true };
    expect(pendingRhinoModelRepair(checked)).toMatchObject({ automatic: true, nextTools: [toolName, 'rhino_native_run_python'] });
    expect(guardDshRhinoTool({ ...checked, calls: [failed, read, fix] }, fix).allow).toBe(true);
    const alternate = { ...pythonCall('changed'), argumentsJson: JSON.stringify({ script: 'verify_profile()' }) };
    expect(guardDshRhinoTool({ ...checked, calls: [failed, alternate] }, alternate).allow).toBe(true);
    expect(guardDshRhinoTool({ ...checked, calls: [failed, read, alternate] }, alternate).allow).toBe(true);
  });
  it.each(["'NoneType' object has no attribute 'IsValid'", "name 'Brep' is not defined", 'division by zero'])(
    'allows a changed correction in a verified clean empty draft with or without another read (%s)', async message => {
      const text = JSON.stringify({ payload: { error: 'Failed', message } }).replace(/'/g, '\\u0027');
      invoke.mockResolvedValueOnce({ ...prepareResult(), emptyRetryVersion: 1 })
        .mockResolvedValueOnce({ ...emptyDraftFailure(), result: { content: [{ type: 'text', text }] } })
        .mockResolvedValueOnce(readContext(0));
      await prepare();
      const error = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python',
        { script: 'build()' }, ctx('trial')).catch(e => e);
      expect(error).toMatchObject({ message: expect.stringContaining(message), geometryVerification: {
        verifiedEmptyDraft: true, unchangedDraftTarget: target, unchangedCount: 0, status: 'no_geometry_change' } });
      const failed = pythonCall('trial', error);
      const result = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_context', {}, ctx('read'));
      const read: ChatToolCall = { ...pythonCall('read'), status: 'completed', toolName: 'rhino_native_get_context',
        argumentsJson: '{}', resultJson: JSON.stringify(result) };
      const fix = { ...pythonCall('fix'), argumentsJson: JSON.stringify({ script: 'validate_new_sections()' }) };
      const scope = (calls: ChatToolCall[]) => ({ ...failureTurn(calls), fullAccess: true, hasReferenceImage: true });
      const checked = [failed, read];
      const turn = scope([...checked, fix]);
      expect(guardDshRhinoTool(scope([failed, fix]), fix).allow).toBe(true);
      expect(guardDshRhinoTool({ ...turn, fullAccess: false }, fix).allow).toBe(false);
      expect(guardDshRhinoTool({ ...turn, officialDocumentId: 43 }, fix).allow).toBe(false);
      expect(guardDshRhinoTool({ ...turn, userText: '只检查模型，不要修改' }, fix).allow).toBe(false);
      expect(guardDshRhinoTool(turn, fix).allow).toBe(true);
      const repair = pendingRhinoModelRepair(scope(checked));
      expect(repair).toMatchObject({ automatic: true, nextTools: [fix.toolName], instruction: expect.stringContaining('内存试算') });
      if (message.includes('NoneType')) expect(repair?.instruction).toContain('先判空');
      expect(assessDshRhinoFinal(scope(checked)).canClaimCompleted).toBe(false);
      const replay = pythonCall('replay');
      expect(guardDshRhinoTool(scope([...checked, replay]), replay).allow).toBe(false);
      const foreign: ChatToolCall = { ...fix, status: 'completed', resultJson: JSON.stringify({
        source: 'rhino', documentId: 42, officialMcp: true, officialTarget: { ...target, pid: 5000 },
        geometryVerification: { version: 1, structuralOnly: true, status: 'no_geometry_change', documentChanged: false, documentId: 42 },
      }) };
      const write = { ...pythonCall('add'), argumentsJson: JSON.stringify({ script: 'doc.Objects.AddBrep(body)' }) };
      expect(guardDshRhinoTool(scope([...checked, foreign, write]), write).allow).toBe(false);
      expect(invoke).toHaveBeenCalledTimes(3);
    });
  it.each([
    [nameError, nameScript],
    ["type object 'Brep' has no attribute 'CreateFromExtrusion'", failedScript],
  ])('prefers a clean verified draft when the host also reports zero geometry for %s', async (message, script) => {
    const failure = { ...emptyDraftFailure(), emptyGeometryVerified: true, emptyGeometryLayerCount: 7,
      result: layeredDraftFailure(message).result };
    invoke.mockResolvedValueOnce({ ...prepareResult(), emptyRetryVersion: 1 })
      .mockResolvedValueOnce(failure).mockResolvedValueOnce(readContext(0));
    await prepare();
    const error = await executeScript(script, 'original').catch(e => e);
    expect(error).toMatchObject({ geometryVerification: { verifiedEmptyDraft: true, unchangedDraftTarget: target } });
    expect(error).not.toHaveProperty('partialWriteEvidence');
    const failed = { ...pythonCall('original', error), argumentsJson: JSON.stringify({ script }) };
    const toolName = 'rhino_native_get_context';
    const result = await executeOfficialRhinoTool(conversationId, 'canvas-one', toolName, {}, ctx('check'));
    const read = { ...pythonCall('check'), status: 'completed' as const, toolName, argumentsJson: '{}', resultJson: JSON.stringify(result) };
    const probe = { ...pythonCall('probe'), argumentsJson: JSON.stringify({ script: 'print(validate_candidate())' }) };
    expect(guardDshRhinoTool({ ...failureTurn([failed, read, probe]), fullAccess: true }, probe).allow).toBe(true);
    invoke.mockResolvedValueOnce({ ...failure, result: { content: [{ type: 'text', text: 'checked' }] } });
    await expect(executeScript('print(validate_candidate())', 'probe')).resolves.toMatchObject({
      geometryVerification: { status: 'no_geometry_change' },
    });
    expect(invoke.mock.calls[3][1].request).not.toHaveProperty('emptyRetryOf');
  });
  it('keeps an isolated custom exception private while retaining verified draft state', async () => {
    const failure = emptyDraftFailure();
    failure.result.content[0].text = JSON.stringify({ payload: { error: 'Failed', message: '客户定制断面没有通过闭合检查' } });
    invoke.mockResolvedValueOnce(prepareResult()).mockResolvedValueOnce(failure);
    await prepare();
    const error = await executeScript('check_section()', 'trial').catch(e => e);
    expect(error).toMatchObject({ message: expect.stringContaining('分步检查'),
      geometryVerification: { verifiedEmptyDraft: true, unchangedDraftTarget: target } });
    expect(String(error)).not.toContain('客户定制');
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
      { checkpointFailed: true }, { emptyGeometryVerified: true }, { reusedCompletedReceipt: true }, { cancelled: true },
      ...['timeout', 'connection lost', '结果未知', 'user cancelled', 'pending', 'private token=abc'].map(message => ({
        result: { content: [{ type: 'text', text: JSON.stringify({ payload: { error: 'Failed', message } }) }] },
      })),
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
  it('lets the model correct a constructor error only after verifying the unchanged draft', async () => {
    const failure = emptyDraftFailure();
    failure.result.content[0].text = JSON.stringify({ payload: { error: 'Failed',
      message: 'Rhino.Geometry.Circle value cannot be converted to Rhino.Geometry.Plane in method Void .ctor(Rhino.Geometry.Plane, Double, Double)' } });
    invoke.mockResolvedValueOnce(prepareResult()).mockResolvedValueOnce(failure);
    await prepare();
    const error = await executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'build()' }, ctx()).catch(e => e);
    expect(error).toMatchObject({ message: expect.stringContaining('需要平面（Plane）'),
      geometryVerification: { verifiedEmptyDraft: true, unchangedDraftTarget: target } });
    expect(error).not.toHaveProperty('partialWriteEvidence');
    const failed = pythonCall('call-1', error);
    expect(pendingRhinoModelRepair(failureTurn([failed]))).toBeUndefined();
    const fix = { ...pythonCall('fix'), argumentsJson: JSON.stringify({ script: 'use_verified_plane()' }) };
    const scope = { ...failureTurn([failed, fix]), fullAccess: true };
    expect(guardDshRhinoTool(scope, fix).allow).toBe(true);
    expect(guardDshRhinoTool({ ...scope, officialDocumentId: 43 }, fix).allow).toBe(false);
    invoke.mockResolvedValueOnce({ ...failure, checkpoint: undefined });
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'test()' }, ctx('missing-proof')))
      .rejects.not.toHaveProperty('geometryVerification.unchangedDraftTarget');
  });
  it('lets the model change its approach after a script failure in an independently verified untouched empty draft', async () => {
    const reply = { ...emptyDraftFailure(), readback: undefined, emptyDraftUnchanged: undefined,
      checkpoint: { outcome: 'not_required', reason: 'unchanged_empty_draft', beforeModified: false, afterModified: false },
      result: { content: [{ type: 'text', text: JSON.stringify({ payload: { error: 'Failed', message: 'Inconsistent local solution' } }) }] } };
    invoke.mockResolvedValueOnce(prepareResult()).mockResolvedValueOnce(reply);
    await prepare();
    const run = (id: string) => executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_run_python', { script: 'build()' }, ctx(id));
    const error = await run('call-1').catch(e => e);
    expect(error).toMatchObject({ geometryVerification: { verifiedEmptyDraft: true, unchangedDraftTarget: target } });
    const failed = pythonCall('call-1', error);
    const fix = { ...pythonCall('fix'), argumentsJson: JSON.stringify({ script: 'recompute()' }) };
    const scope = { ...failureTurn([failed, fix]), fullAccess: true };
    expect(guardDshRhinoTool(scope, fix).allow).toBe(true);
    expect(guardDshRhinoTool(scope, pythonCall('fix')).allow).toBe(false);
    invoke.mockResolvedValueOnce({ ...reply, checkpoint: { ...reply.checkpoint, afterModified: true } });
    await expect(run('changed')).rejects.not.toHaveProperty('geometryVerification.unchangedDraftTarget');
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
    await expect(executeOfficialRhinoTool(conversationId, 'canvas-one', 'rhino_native_get_viewport_image', {}, ctx('invalid-picture')))
      .rejects.toThrow('未收到有效的 Rhino 视口图片');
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
