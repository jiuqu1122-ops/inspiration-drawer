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
    prepareCanvasRhinoTurn:(id,text,next) => prepareBackgroundRhinoTurn(id,'canvas-mouse',requestedRhinoMajor(text)??next?.requestedMajor,text,next?.useExistingWorkspace),
    additionalTools:getRhinoTools,executeTool:withRhinoTools(vi.fn(), 'canvas-mouse') });
  const last = () => [...messages.values()].filter(m => m.role === 'assistant').pop()!;
  return {requests, kernel, last, stop: () => runtime.stop(last().conversationId),
    send:() => runtime.sendMessage('帮我调用rhino9建模这个鼠标',[{id:'mouse',type:'image',path:'C:/fixture/mouse.png'}])};
}

it.each([finish(), final])('finishes without injecting a viewport or review after a model decision', async result => {
  const f = fixture([write('壳'), result]);
  await f.send();
  expect(f.kernel).toEqual(['context','build','export']);
  expect(f.last().status).toBe('completed');
  expect(f.requests).toHaveLength(2);
});

it('permits an optional comparison and a further edit without a forced second review', async () => {
  const f = fixture([write('壳'), tool(view), verdict(false), write('补充'), final]);
  await f.send();
  expect(f.kernel).toEqual(['context','build','preview','revision','build','export']);
  expect(f.last().toolCalls.some(c => c.toolName === accepted && c.status === 'completed')).toBe(true);
  expect(f.requests).toHaveLength(5);
});

it('returns a failed capture to the active model and accepts its alternative method', async () => {
  const f = fixture([write('壳'), tool(view), req => {
    expect(JSON.stringify(req.messages)).toContain('当前工作件视口暂时不可用');
    return write('补充');
  }, final], false, 1);
  await f.send();
  expect(f.kernel).toEqual(['context','build','preview','build','export']);
});

it('keeps the draft and never injects a review after an interrupted answer', async () => {
  const f = fixture([write('壳'), tool(view), truncated]);
  await f.send();
  expect(f.requests).toHaveLength(3);
  expect(f.last().status).toBe('error');
  expect(f.kernel.filter(x => x === 'build')).toHaveLength(1);
});
