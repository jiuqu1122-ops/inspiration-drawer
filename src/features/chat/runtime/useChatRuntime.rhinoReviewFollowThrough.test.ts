import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../model/chatTypes';
import type { DshTurnRequest } from './dshTurnClient';
import type { DshTestModelResult } from './testSupport/dshTestTransport';
import { syntheticVerificationFixture } from './testSupport/syntheticVerificationFixture';
// @ts-expect-error Node-only installed DSH worker fixture.
import { createRhinoDshWorkerTransport } from './testSupport/rhinoDshWorker.mjs';
import { useChatRuntime } from './useChatRuntime';
import { getRhinoTools, withRhinoTools } from '../../rhino/useRhinoBridge';
import { DSH_RHINO_VISUAL_REVIEW_TOOL as assess } from '../../rhino/dshRhinoAcceptance';
import { RHINO_HEADLESS_BUILD_TOOL as build, prepareBackgroundRhinoTurn } from '../../rhino/rhinoHeadless';
import { requestedRhinoMajor } from '../../rhino/rhinoRequestIntent';
import { RHINO_REFERENCE_REVIEW_TOOL as view } from '../../rhino/rhinoProtocol';
import { RHINO_REFERENCE_FIDELITY_ASSESSMENT_TOOL as accepted } from '../../rhino/rhinoVisualFidelity';
import { readRhinoReviewInterruption } from '../components/chatRhinoReviewInterruption';
import { loadRhinoStepPreviews } from '../storage/rhinoStepPreviews';

const h = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', async () => ({ invoke: h.invoke, Channel: (await import('./testSupport/dshTestTransport')).DshTestChannel }));
vi.mock('@tauri-apps/api/event', () => ({listen: async () => () => {}}));
vi.mock('react', async original => ({...await original<typeof import('react')>(), useEffect: () => {}, useRef: (current:unknown) => ({current}), useState: (v:unknown) =>
  [typeof v === 'function' ? v() : v, () => {}], useCallback: (f:unknown) => f, useMemo: (f:() => unknown) => f()}));
vi.mock('../../designMemory/context', async original => ({...await original<typeof import('../../designMemory/context')>(),
  recallDesignMemoryForTurn: async () => null, validateDesignMemoryMessages: async () => {}, designMemoryKindsInMessages: () => [], getDesignMemoryTurnReport: () => null}));
vi.mock('../../designMemory/sources', () => ({rememberExplicitChatDesign: async () => {}, designMemoryProjectId: (id:string) => id,
  beginChatDesignSummaryMemory: async () => null, completeChatDesignSummaryMemory: async () => {}}));

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9ioAAAAASUVORK5CYII=';
const ref = 'reference-images/mouse.png';
let seq = 0;
const tool = (name:string, args:object = {}) => ({content:'', toolCalls:[{id:'call-' + ++seq, name, arguments:JSON.stringify(args)}]});
const write = (name:string) => tool(build, {operation:'box', name});
const verdict = (good:boolean) => tool(assess, { status:good ? 'complete' : 'needs_improvement',
  issues:good ? [] : ['底壳局部穿出','侧键、箭形灯标和细纹尚未还原'], correctionPlan:good ? '' : '调整底壳与侧键间距', blockedReason:'' });
const final = {content:'全部验收并交付。', toolCalls:[]};
const truncated = Error('模型达到了单轮输出长度上限，回复不完整，本批工具没有执行。');
const finish = () => tool('finish_task', {summary:'模型已完成。'});
type Reply = DshTestModelResult | Error | ((req:DshTurnRequest) => DshTestModelResult | Promise<DshTestModelResult>);

beforeEach(() => {
  const values = new Map();
  vi.stubGlobal('localStorage', {getItem:(k:string) => values.get(k) ?? null,setItem:(k:string,v:string) => values.set(k,v)});
  vi.stubGlobal('window',Object.assign(new EventTarget(),{setTimeout,clearTimeout}));
  vi.stubGlobal('createImageBitmap', async () => ({width:1,height:1,close() {}}));
  vi.stubGlobal('document',{ createElement:() => ({ getContext:() => ({drawImage() {},fillRect() {}}),
    toBlob:(done:BlobCallback) => done(new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))],{type:'image/png'})) }) });
});
afterEach(() => { vi.unstubAllGlobals(); });

function fixture(replies:Reply[], stale = false, initialPreviewFailures = 0) {
  const requests:DshTurnRequest[] = [], kernel:string[] = [], messages = new Map<string, ChatMessage>();
  const objects:Array<{id:string; name:string; geometryType:string; valid:boolean; closed:boolean}> = [];
  const revision = () => 'standalone:9:' + objects.length.toString(16).padStart(64,'0');
  const transport = createRhinoDshWorkerTransport({
    async forward(request:DshTurnRequest) {
      if (request.requestId.startsWith('chat-intent-')) return {content:'specialized',toolCalls:[]};
      requests.push(request);
      const reply = replies.shift();
      if (!reply || reply instanceof Error) throw reply ?? Error('Unexpected extra provider call');
      return typeof reply === 'function' ? reply(request) : reply;
    },
    async fallback(cmd:string, args:Record<string,any>) {
      const verification = syntheticVerificationFixture(cmd, args); if (verification) return verification;
      if (cmd === 'chat_list_messages') return {messages:[...messages.values()],hasMore:false};
      if (cmd === 'chat_upsert_message') { messages.set(args.message.id,args.message); return args.message; }
      if (cmd === 'chat_upsert_tool_call') return args.call;
      if (cmd === 'chat_upsert_conversation') return args.conversation;
      if (cmd === 'github_skills_request') return [];
      if (cmd !== 'rhino_headless_mcp_call') return null;
      kernel.push(args.tool);
      switch (args.tool) {
        case 'context': return {rhinoVersion:'9.0',objects:[...objects]};
        case 'inspect': return {objects:[...objects]};
        case 'build':
          if (args.arguments.size?.[0] === 0) throw 'RHINO_HEADLESS_GEOMETRY_REJECTED: Invalid solid dimensions';
          if (args.arguments.operation === 'difference') objects.splice(-2);
          if (args.arguments.operation === 'subd') objects.pop();
          objects.push({id:crypto.randomUUID(),name:args.arguments.name,geometryType:args.arguments.operation === 'subd' ? 'SubD' : 'Brep', valid:true,closed:true});
          return {operation:args.arguments.operation,committed:true,objects:[...objects]};
        case 'preview':
          if (initialPreviewFailures-- > 0) throw new Error('当前工作件视口暂时不可用');
          return {headlessRevision:revision(), data:png};
        case 'revision': return {headlessRevision:stale ? 'standalone:9:' + 'f'.repeat(64) : revision()};
        case 'export': return {readback:{verified:true,objects:[...objects]},files:[{format:'3dm',path:'C:/fixture/mouse.3dm'}]};
        default: throw Error('Unexpected kernel tool: ' + args.tool);
      }
    },
  });
  h.invoke.mockImplementation(transport.invoke);
  const runtime = useChatRuntime({ model:'fixture', approvalMode:'auto', resolveAttachmentUrl:async () => ref,
    conversationScope:'desktop',getActiveCanvasId:() => 'canvas-mouse',
    // Exercise the historical review/recovery algorithm with its explicit legacy fixture;
    // the production desktop route now admits official MCP tools and never this fixed builder.
    prepareCanvasRhinoTurn:(id,text,next) => prepareBackgroundRhinoTurn(id,'canvas-mouse',requestedRhinoMajor(text)??next?.requestedMajor,text,next?.useExistingWorkspace),
    additionalTools:getRhinoTools,executeTool:withRhinoTools(vi.fn(), 'canvas-mouse') });
  const last = () => [...messages.values()].filter(m => m.role === 'assistant').pop()!;
  return {requests, kernel, last, stop: () => runtime.stop(last().conversationId),
    send:() => runtime.sendMessage('帮我调用rhino9建模这个鼠标',[{id:'mouse',type:'image',path:'C:/fixture/mouse.png'}])};
}

it.each([() => truncated, finish])('reuses only the latest of four captures after a truncated final or premature finish', async stop => {
  const f = fixture([write('壳'),...Array.from({length:4},()=>tool(view)),stop(), req => {
    expect(req.tools.map(t => (t.function as {name:string}).name)).toEqual([assess]);
    expect(JSON.stringify(req.messages)).toContain(ref);
    expect(JSON.stringify(req.messages)).toContain(png);
    return verdict(true);
  },final]);
  await f.send();
  expect(f.kernel, f.last()?.content).toEqual(['context','build','preview','preview','preview','preview','revision','export']);
  expect(f.last().status).toBe('completed');
});

it('completes after changing construction following an edit rejected until the current review',async () => {
  const f = fixture([write('body'),tool(view),verdict(false),write('front seat'),write('back seat'),
    tool(view),verdict(false),write('alternative seat'),tool(view),verdict(true),final]);
  await f.send();
  expect(f.last().status,f.last().content).toBe('completed');
  expect(f.last().toolCalls.some(c => c.toolName === build && c.status === 'error')).toBe(true);
  expect(f.kernel.filter(name => name === 'build')).toHaveLength(3);
  const delivery = JSON.parse(f.last().toolCalls[f.last().toolCalls.length - 1].resultJson!);
  expect(delivery.draft).not.toBe(true);
  expect(delivery.readback).toMatchObject({verified:true});
});

it('retains the accepted review viewport after an extra unaccepted capture',async () => {
  const f = fixture([write('body'),tool(view),verdict(false),tool(view),verdict(true),finish(),
    write('local correction'),tool(view),verdict(true),final]);
  await f.send();
  expect(f.last().status,f.last().content).toBe('completed');
  expect(f.kernel.filter(name => name === 'build')).toHaveLength(2);
});

it('captures the last edit before accepting a fresh review',async () => {
  const f = fixture([write('底壳'),tool(view),verdict(false),write('侧键'),truncated,tool(view),verdict(true),final]);
  await f.send();
  const calls = f.last().toolCalls;
  expect(f.kernel, f.last().content).toEqual(['context','build','preview','revision','build','preview','revision','export']);
  expect(calls.filter(c => c.toolName === accepted).map(c => JSON.parse(c.resultJson!).reviewedWriteId))
    .toEqual(calls.filter(c => c.toolName === build).map(c => c.id));
});

it('recaptures after a failed observation before allowing assessment without repeating geometry writes', async () => {
  const f = fixture([write('零件'), truncated, ...Array.from({length:5},()=>tool(view)), verdict(true), final], false, 4);
  await f.send();
  expect(f.kernel, f.last().content).toEqual(['context','build',...Array(5).fill('preview'),'revision','export']);
  expect(f.last().status).toBe('completed');
});

it.each([false,true])('recovers malformed review fields against the same saved geometry, reused capture=%s', async reuse => {
  const malformed = tool(assess, {status:'needs_improvement', issues:['轮廓'], correctionPlan:'调整轮廓', blockedReason:'未知'});
  const early = reuse ? [tool(view),truncated] : [truncated,tool(view)];
  const f = fixture([write('主件'),...early,malformed,tool(view),verdict(true),final]);
  await f.send();
  expect(f.last().status, f.last().content).toBe('completed');
  expect(f.kernel).toEqual(['context','build','preview','preview','revision','export']);
});

it('automatically performs one authorized refinement when a premature finish follows a negative assessment',async () => {
  const f = fixture([write('底壳'),tool(view),verdict(false),finish(),write('侧键'),tool(view),verdict(true),final]);
  await f.send();
  expect(f.kernel, f.last().content).toEqual(['context','build','preview','revision','revision','build','preview','revision','export']);
});

it('keeps the assessed view when an extra capture was rejected before dispatch', async () => {
  const f = fixture([write('壳'),tool(view),verdict(false),finish(),tool(view),write('侧键'),tool(view),verdict(true),final]);
  await f.send();
  expect(f.kernel, f.last().content).toEqual(['context','build','preview','revision','revision','build','preview','revision','export']);
  expect(f.last().status).toBe('completed');
});

it('starts a fresh refinement when the model proposes its next edit immediately after assessment', async () => {
  const inspect = () => tool('rhino_native_headless_inspect');
  const f = fixture([write('底壳'),tool(view),verdict(false),finish(),
    req => {
      expect(JSON.stringify(req.messages)).toContain(png);
      return inspect();
    },write('侧键'),tool(view),verdict(false),
    write('提前提出的修正'),inspect(),write('倒角'),tool(view),verdict(true),final]);
  await f.send();
  const trace = f.last().toolCalls.map(c => [c.toolName, c.status, JSON.parse(c.resultJson || '{}').error]);
  expect(f.last().status, JSON.stringify(trace)).toBe('completed');
  expect(f.kernel.filter(n => n === 'build')).toHaveLength(3);
  expect(f.kernel.filter(n => n === 'inspect')).toHaveLength(2);
  expect(f.last().toolCalls.filter(c => c.toolName === accepted)).toHaveLength(3);
});

it.each([{operation:'move',vector:[0,0,0]}, {operation:'rotate',angleDegrees:360}])('requests a changed edit after an ineffective transform', async transform => {
  const skipped = tool(build,{...transform,ids:['029d36ed-648b-481a-8803-a5382342ce87']});
  const f = fixture([write('底壳'),tool(view),verdict(false),finish(),skipped,write('侧键'),tool(view),verdict(true),final]);
  await f.send();
  const trace = f.last().toolCalls.map(c => [c.toolName, c.status, JSON.parse(c.resultJson || '{}').error]);
  expect(f.last().status, JSON.stringify(trace)).toBe('completed');
  expect(f.kernel.filter(n => n === 'build')).toHaveLength(2);
  expect(f.last().toolCalls.filter(c => c.toolName === accepted)).toHaveLength(2);
});

it('continues a targeted edit after a verified unchanged rejection without consuming another visual review', async () => {
  const edit = (width:number) => tool(build,{ operation:'box', name:'侧键', size:[width,4,2] });
  const f = fixture([write('底壳'),tool(view),verdict(false),finish(),edit(0),edit(6),tool(view),verdict(true),final]);
  await f.send();
  expect(f.last().status, f.last().content).toBe('completed');
  expect(f.last().toolCalls.filter(c => c.toolName === accepted)).toHaveLength(2);
  expect(f.kernel.filter(n => n === 'build')).toHaveLength(3);
  expect(f.kernel[f.kernel.length - 1]).toBe('export');
});

it('delivers the latest mouse SubD and its view after fifteen reviewed corrections and an undispatched sixteenth edit', async () => {
  const cut = () => tool(build, {operation:'difference',name:'前端缺口'});
  const skill = (resourcePath:string) => tool('rhino_read_modeling_skill_resource',{resourcePath});
  const initial = ['loft','loft','loft','loft','loft','box','difference','box','difference','revolve','extrude'];
  const f = fixture([tool('search_tools',{query:'Rhino'}),skill('references/modeling-methods.md'),
    ...initial.map((operation,i) => tool(build,{operation,name:'零件' + i})),skill('references/acceptance.md'),
    tool(view),verdict(false),tool(build,{operation:'extrude',name:'切削体'}),cut(),tool(view),verdict(false),cut(),
    tool(view),verdict(false),tool(build,{operation:'subd',name:'掌托'}),tool(view),verdict(false),
    ...Array.from({length:12},(_,i)=>[tool(build,{operation:'subd',name:'掌托修正'+i}),tool(view),verdict(false)]).flat(),
    tool('rhino_native_headless_inspect'),tool(build,{operation:'edit_subd',name:'掌托'}),final]);
  await f.send();
  const m = f.last(), calls = m.toolCalls;
  expect(f.kernel.filter(n => n === 'build'), m.content).toHaveLength(26);
  expect(f.kernel.filter(n => n === 'revision')).toHaveLength(16);
  expect(f.kernel[f.kernel.length - 1]).toBe('export');
  expect(JSON.parse(calls[calls.length - 1].resultJson!)).toMatchObject({ draft: true, readback: { verified: true } });
  expect(m.status).toBe('error');
  const newestFirst = [...calls].reverse();
  const lastReview = newestFirst.find(c => c.toolName === accepted)!;
  const lastWrite = newestFirst.find(c => c.toolName === build && c.status === 'completed')!;
  const lastView = newestFirst.find(c => c.toolName === view && c.status === 'completed')!;
  expect(JSON.parse(lastReview.resultJson!).reviewedWriteId).toBe(lastWrite.id);
  expect(JSON.parse(calls[calls.length - 2].resultJson!)).toMatchObject({dispatched:false,error:expect.stringContaining('已完成 15 轮自动修正')});
  expect(m.content).toContain('7 个几何对象');
  expect(m.content).toContain('底壳局部穿出');
  expect(m.content).toContain('侧键、箭形灯标和细纹尚未还原');
  expect(m.content).not.toContain('需要该版本的新视口');
  // A separately built desktop file in a subsequent message cannot become this turn's revision.
  const shadow = {...calls[23],id:'other-model',messageId:'next-turn',
    resultJson:JSON.stringify({operation:'subd',committed:true,objects:Array.from({length:33},() => ({id:crypto.randomUUID(),valid:true,closed:true,geometryType:'SubD',name:'掌托'}))})};
  const display = readRhinoReviewInterruption({...m,toolCalls:[...calls,shadow]});
  expect(display?.summary).toBe(m.content);
  expect(display?.preview?.id).toBe(lastView.id);
  expect(await loadRhinoStepPreviews(m.id,lastView.id)).toHaveLength(1);
});

it('rejects stale visual evidence and delivers a draft without certifying appearance',async () => {
  const f = fixture([write('壳'),tool(view),truncated,verdict(true),final,tool(view),verdict(true),final],true);
  await f.send();
  expect(f.kernel, f.last().content).toEqual(['context','build','preview','revision','preview','revision','export']);
  expect(f.last().toolCalls.some(c => c.toolName === accepted)).toBe(false);
  expect(f.last().content).toContain('工作件或视口已变化');
  expect(readRhinoReviewInterruption(f.last())?.preview).toBeUndefined();
});

it('preserves cancellation during the recovery request',async () => {
  const f = fixture([write('壳'),tool(view),truncated,async () => { await f.stop(); return verdict(true); }]);
  await f.send();
  expect(f.kernel, f.last().content).toEqual(['context','build','preview']);
  expect(f.last().status).toBe('cancelled');
});
