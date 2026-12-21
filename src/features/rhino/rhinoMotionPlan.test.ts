import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DshTurnOptions } from '../chat/runtime/dshTurnClient';
import { planRhinoMotion, type MotionRequest } from './rhinoMotionPlan';
import { playRhinoProcess } from './rhinoProcessReplay';

const { invoke, run } = vi.hoisted(() => ({ invoke:vi.fn(), run:vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('../chat/runtime/dshTurnClient', () => ({ runDshTurn:run }));

const sourceKey = 'd'.repeat(64);
const workspaceId = 'da0faa09-ee59-44cc-b03b-23c875a55646';
const accountId = 'c'.repeat(64);
const parts = ['lower drawer', 'handle', 'rotor'].map(name => ({
  id:crypto.randomUUID(), name, geometryType:'Rhino.Geometry.Brep', min:[0,0,0], max:[6,8,0],
}));
const context = { sourceKey, units:'Millimeters', objects:parts };
const slide = { ids:[1,2], pivot:[0,0,0], axis:[0,0,1], degrees:0, move:[0,8,0] };
const spin = { ids:[3], pivot:[3,4,0], axis:[0,1,0], degrees:-180, move:[0,0,3] };
const settled = vi.fn();
const input: MotionRequest = {
  request:'Pull it out while rotating and raising the rotor.', model:'selected-model', onSettled:settled,
  history:[{ role:'user', content:'刚才说的是下层抽屉', status:'completed', conversationId:'chat',
    createdAt:1, attachments:[], id:'old', toolCalls:[{ id:'tool', messageId:'old', status:'completed',
      toolName:'rhino_native_run_python', argumentsJson:'private-script', resultJson:'private-result', createdAt:1 }] }],
};
const send = (signal = new AbortController().signal, record = false) =>
  playRhinoProcess({ conversationId:'chat', canvasId:'default', messageId:'answer', animate:true, record, motion:input, signal });
const receipt = { restored:true, geometryUnchanged:true, animated:true, frames:61, objectCount:3, stageCount:2 };
const answer = (tracks: unknown[]) => ({ content:JSON.stringify({tracks}), toolCalls:[] });

beforeEach(() => {
  invoke.mockReset();
  run.mockReset();
  settled.mockReset();
  vi.stubGlobal('localStorage', { getItem:(key: string) => key === 'rhino-official-workspace-v1:chat:default'
    ? JSON.stringify({ workspaceId, accountId, mode:'draft' }) : null });
});
afterEach(() => vi.unstubAllGlobals());

it('uses the selected model without tools, maps indices to the same bound snapshot and combines motions', async () => {
  invoke.mockResolvedValueOnce(context).mockResolvedValueOnce({ ...receipt, recoveredFromFile:true });
  run.mockResolvedValueOnce(answer([slide,spin]));
  const result = await send();
  expect(run).toHaveBeenCalledTimes(1);
  const turn: DshTurnOptions = run.mock.calls[0][0];
  expect(turn.request).toMatchObject({ tools:[], stream:false, usageContext:'system_internal', model:input.model });
  await expect(turn.onTool({ callId:'bad', name:'run_python', arguments:'{}', round:1 })).rejects.toThrow();
  const payload = String(turn.request.messages[1].content);
  expect(payload).not.toContain(sourceKey);
  for (const part of parts) expect(payload).not.toContain(part.id);
  expect(payload).not.toMatch(/private-script|private-result/);
  expect(JSON.parse(payload)).toMatchObject({ previousMessages:[{ text:input.history[0].content }],
    request:input.request, objects:parts.map((part,i) => ({ index:i+1, name:part.name })) });
  const scope = { conversationId:'chat', workspaceId, expectedAccountId:accountId };
  expect(invoke.mock.calls).toEqual([
    ['desktop_rhino_official_mcp', { ...scope, request:{action:'motionContext'} }],
    ['desktop_rhino_official_mcp', { ...scope, request:{action:'playback', animate:true, record:false, motionPlan:{
      sourceKey, tracks:[{ ...slide, ids:[parts[0].id,parts[1].id] }, { ...spin, ids:[parts[2].id] }],
    }} }],
  ]);
  expect(settled).toHaveBeenCalledOnce();
  expect(result.content).toContain('运动示意');
  expect(result.content).toContain('3DM');
  expect(result.content).not.toContain('铰链');
});

it('plays and publishes one animated object when the one group was explicitly planned', async () => {
  invoke.mockResolvedValueOnce({ ...context, objects:[parts[0]] }).mockResolvedValueOnce({
    ...receipt, stageCount:1, objectCount:1, video:{source:'local-render', nativeRhino:true,
      media:[{type:'video', path:'D:/results/Rhino-motion-123.mp4', name:'Rhino-motion-123.mp4'}]},
  });
  run.mockResolvedValueOnce(answer([{ ...spin, ids:[1] }]));
  expect((await send(undefined,true)).call).toMatchObject({toolName:'local_video', messageId:'answer', status:'completed'});
  expect(invoke.mock.calls[1][1].request.motionPlan.tracks[0].ids).toEqual([parts[0].id]);
});

it.each([true,false])('keeps native hinge detection for auto or an empty snapshot, empty=%s', async empty => {
  invoke.mockResolvedValueOnce(empty ? {objects:[]} : context).mockResolvedValueOnce(receipt);
  run.mockResolvedValueOnce({ content:'auto', toolCalls:[] });
  expect((await send()).content).toContain('铰链');
  expect(invoke.mock.calls[1][1].request).toEqual({action:'playback', animate:true, record:false});
  expect(run).toHaveBeenCalledTimes(empty ? 0 : 1);
  expect(settled).toHaveBeenCalledTimes(empty ? 0 : 1);
});

it.each([
  'clarify', 'run_python()', JSON.stringify({ sourceKey, tracks:[slide] }),
  ...[[], [slide,slide], [{...slide, ids:[0]}], [{...slide, ids:[4]}], [{...slide, ids:[1.5]}],
    [{...slide, ids:[parts[0].id]}], [{...slide, ids:[]}], [{...slide, script:'import Rhino'}],
    [{...slide, axis:[0,0,0]}], [{...spin, degrees:361}], [{...slide, pivot:[1e10,0,0]}],
    [{...slide, move:[0,40.1,0]}], [{...slide, move:[0,0,0]}], [{...slide, axis:[0,1]}],
    [{...spin, pivot:undefined}]].map(tracks => answer(tracks).content),
])('requests clarification without dispatching unsafe or ambiguous motion %s', async content => {
  invoke.mockResolvedValueOnce(context);
  run.mockResolvedValueOnce({ content, toolCalls:[] });
  const result = await send();
  expect(result.content).toContain('请确认');
  expect(result.call).toBeUndefined();
  expect(invoke).toHaveBeenCalledOnce();
});

it('enforces group and part limits across tracks and permits the exact movement boundary', async () => {
  const objects = Array.from({length:128}, () => ({...parts[0], id:crypto.randomUUID()}));
  const plan = (tracks:unknown[]) => {
    run.mockResolvedValueOnce(answer(tracks));
    return planRhinoMotion({...context,objects},input,new AbortController().signal);
  };
  const tracks = Array.from({length:7}, (_,i) => ({ ...slide, ids:[i+1], move:[0,40,0] }));
  await expect(plan(tracks)).resolves.toBe('clarify');
  await expect(plan(tracks.slice(0,6))).resolves.toMatchObject({sourceKey});
  const full = { ...slide, ids:objects.map((_,i) => i+1) };
  await expect(plan([full])).resolves.toMatchObject({sourceKey});
  await expect(plan([full,{...slide,ids:[129]}])).resolves.toBe('clarify');
});

it('rejects invalid context before the model sees it, and cancels before native playback', async () => {
  for (const bad of [{...context,objects:[parts[0],parts[0]]}, {...context,sourceKey:'invalid'},
    {...context,objects:[{...parts[0],id:'00000000-0000-0000-0000-000000000000'}]},
    {...context,objects:[{...parts[0],max:[NaN,0,0]}]}]) {
    await expect(planRhinoMotion(bad,input,new AbortController().signal)).resolves.toBe('clarify');
  }
  expect(run).not.toHaveBeenCalled();
  const controller = new AbortController();
  invoke.mockResolvedValueOnce(context);
  run.mockImplementationOnce(async () => { controller.abort(); return answer([slide]); });
  await expect(send(controller.signal)).rejects.toMatchObject({name:'AbortError'});
  expect(invoke).toHaveBeenCalledOnce();
  expect(settled).toHaveBeenCalledOnce();
});
