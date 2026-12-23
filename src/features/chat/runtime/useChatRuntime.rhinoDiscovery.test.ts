import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { getGeneratedMediaFromToolCall, getPublishedVideoFiles, parseChatToolResult, type ChatMessage, type ChatToolExecutor } from '../model/chatTypes';
import { deliveredFiles } from './chatDeliveryLedger';
import type { DshTestModelResult } from './testSupport/dshTestTransport';
import { syntheticVerificationFixture } from './testSupport/syntheticVerificationFixture';
// @ts-expect-error Node-only worker/stdio fixture outside the application's DOM tsconfig.
import { createRhinoDshWorkerTransport } from './testSupport/rhinoDshWorker.mjs';
import type { DshTurnRequest } from './dshTurnClient';
const localModelFetch = globalThis.fetch;
type FixtureReply = DshTestModelResult | Promise<DshTestModelResult> | Error
  | ((request: DshTurnRequest) => Promise<DshTestModelResult>);
const h = vi.hoisted(() => ({ invoke: vi.fn(), intent: 'specialized', replies: [] as FixtureReply[], requests: [] as Array<Record<string, any>>, messages: new Map<string, ChatMessage>(), deferStateUpdaters: false }));
vi.mock('react', () => ({ useEffect: () => {}, useRef: (current: unknown) => ({ current }), useState: (initial: unknown) => { let value = typeof initial === 'function' ? initial() : initial; return [value, (next: unknown) => { if (typeof next === 'function' && h.deferStateUpdaters) return; value = typeof next === 'function' ? next(value) : next; }]; }, useCallback: (callback: unknown) => callback, useMemo: (factory: () => unknown) => factory() }));
vi.mock('@tauri-apps/api/core', async () => ({
 invoke: h.invoke, Channel: (await import('./testSupport/dshTestTransport')).DshTestChannel,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../../designMemory/context', async original => ({ ...await original<typeof import('../../designMemory/context')>(), recallDesignMemoryForTurn: vi.fn(async () => null), validateDesignMemoryMessages: vi.fn(async () => {}), designMemoryKindsInMessages: () => [], getDesignMemoryTurnReport: () => null }));
vi.mock('../../designMemory/sources', () => ({ rememberExplicitChatDesign: vi.fn(async () => {}), designMemoryProjectId: (id: string) => id, beginChatDesignSummaryMemory: vi.fn(async () => null), completeChatDesignSummaryMemory: vi.fn(async () => {}) }));
import { RHINO_REFERENCE_FIDELITY_ASSESSMENT_TOOL as quality } from '../../rhino/rhinoVisualFidelity';
import { useChatRuntime } from './useChatRuntime';
import { ChatInteractions } from '../interaction/chatInteraction';
import * as liveBridge from '../../rhino/useRhinoBridge';
import * as workspacePermission from './chatWorkspace';
import { DSH_RHINO_VISUAL_REVIEW_TOOL, dshRhinoVisualReviewTool } from '../../rhino/dshRhinoAcceptance';
import { registerRhinoNativeTools, rhinoToolDefinitions, RHINO_REFERENCE_REVIEW_TOOL, type RhinoNativeTool } from '../../rhino/rhinoProtocol';
import { readRhinoModelingSkillResource, RHINO_MODELING_SKILL_RESOURCE_TOOL, RHINO_PRODUCT_MODELING_INSTRUCTION, RHINO_REFERENCE_IMAGE_ANALYSIS_INSTRUCTION } from '../../rhino/rhinoProductModelingKnowledge';
import { getSelectedChatSkill, RHINO_MODELING_SKILL_ID, selectChatSkill } from '../skills/chatSkills';
import { RHINO_DESIGN_SOP_SKILL_ID } from '../skills/productDesignSop';
import { gh2ModelTools, GH2_VERIFY_MODEL_TOOL, GH2_REPAIR_OUTPUTS_TOOL } from '../../rhino/rhinoGh2Model';
import { compareDocumentGeometrySnapshots, RhinoDocumentGeometryWriteError, type DocumentGeometrySnapshot } from '../../rhino/rhinoDocumentGeometry';
import { RhinoNativeMcpToolError } from '../../rhino/rhinoScriptPreflight';
import { RHINO_HEADLESS_BUILD_TOOL, RhinoHeadlessGeometryError, prepareBackgroundRhinoTurn } from '../../rhino/rhinoHeadless';
import { getRhinoTools, withRhinoTools } from '../../rhino/useRhinoBridge';
import { requestedRhinoMajor, type RhinoContinuation } from '../../rhino/rhinoRequestIntent';
// These historical visual-delivery fixtures exercise the legacy guard algorithm,
// not the desktop's new official-MCP admission route or permission to mutate an old workpiece.
const prepareBoundRhinoTurn=(id:string,canvas:string,prompt:string,continuation?:RhinoContinuation)=>
  prepareBackgroundRhinoTurn(id,canvas,requestedRhinoMajor(prompt)??continuation?.requestedMajor,prompt,continuation?.useExistingWorkspace);
import { createChatVisionAttachmentResolver } from '../attachments/chatVisionAttachmentResolver';
const executed=vi.fn(async(_name:string): Promise<Record<string,unknown>>=>({source:'rhino',content:'{"hits":[]}'}));
const search='rhino_native_g1_search_components';
const tools:RhinoNativeTool[]=[
 ...gh2ModelTools(),
 {name:'rhino_native_g2_get_canvas_graph',description:'Read GH2 graph',readOnly:true,destructive:false,inputSchema:{type:'object',properties:{}}},
 {name:'rhino_native_g2_apply_graph',description:'Edit GH2 graph',readOnly:false,destructive:false,inputSchema:{type:'object',properties:{}}},
 {name:'rhino_native_g2_solve_canvas',description:'Solve GH2 graph',readOnly:false,destructive:false,inputSchema:{type:'object',properties:{}}},
 {name:search,description:'Search components',readOnly:true,destructive:false,inputSchema:{type:'object',required:['query'],properties:{query:{type:'string'},limit:{type:'integer'}}}},
 {name:'rhino_native_g1_get_canvas_graph',description:'Read graph',readOnly:true,destructive:false,inputSchema:{type:'object',properties:{}}},
 {name:'rhino_native_g1_apply_graph',description:'Edit graph',readOnly:false,destructive:false,inputSchema:{type:'object',properties:{}}},
 {name:'rhino_native_g1_solve_graph',description:'Solve graph',readOnly:false,destructive:false,inputSchema:{type:'object',properties:{}}},
 {name:'rhino_native_get_viewport_image',description:'Host camera-configurable viewport capture',readOnly:false,destructive:false,inputSchema:{type:'object',properties:{}}},
 {name:'rhino_native_run_python',description:'Run Python script',readOnly:false,destructive:true,inputSchema:{type:'object',properties:{script:{type:'string'}}}},
 {name:'rhino_native_zoom_to_layer',description:'Zoom to a layer in the bound viewport',readOnly:false,destructive:false,inputSchema:{type:'object',required:['layer'],properties:{layer:{type:'string'}}}},
 {name:'rhino_native_save_doc',description:'Save the bound Rhino document',readOnly:false,destructive:true,inputSchema:{type:'object',properties:{}}},
];
const setup=(resolveAttachmentUrl: NonNullable<Parameters<typeof useChatRuntime>[0]['resolveAttachmentUrl']> = async()=> 'data:image/png;base64,reference-fixture', options: Partial<Parameters<typeof useChatRuntime>[0]> = {})=>useChatRuntime({model:'fixture',runtimeContextTokens:128_000,approvalMode:'auto',resolveAttachmentUrl,executeTool:executed,additionalTools:(id,source)=>{
 if(source!=='rhino')return [];registerRhinoNativeTools(id,tools);return [...tools.map(t=>({type:'function' as const,function:{name:t.name,description:t.description,parameters:t.inputSchema}})), ...rhinoToolDefinitions];
},...options});
const call=(id:string,args:Record<string,unknown>,name=search)=>({content:'',toolCalls:[{id,name,arguments:JSON.stringify(args)}]});
// Same inventory fields as BackgroundRhinoModel.Build and the document snapshot adapter.
const nativePart = (name: string, id: string, geometryType = 'SubD') => ({id,name,geometryType,valid:true,closed:true});
const bodyPart = nativePart('body','a1111111-1111-4111-8111-111111111111');
const wingPart = nativePart('wing','b1111111-1111-4111-8111-111111111111');
const beforeWrite: DocumentGeometrySnapshot = {version:1,documentId:12,units:'Millimeters',tolerance:.01,objectCount:0,objects:[],documentChanged:false,readOnly:true};
const writeReceipt = {source:'rhino', documentId:12, content:'Committed', geometryVerification:compareDocumentGeometrySnapshots(
 beforeWrite, {...beforeWrite,objectCount:1,objects:[{...bodyPart,isValid:true,isSolid:true,isSubD:true,solidOrientation:'Outward'}]},true)};
const unchangedReceipt = { source: 'rhino', documentId: 12, content: 'Inspection completed',
  geometryVerification: compareDocumentGeometrySnapshots(beforeWrite, beforeWrite, false) };
const confirmedWriteFailure = (message: string) => new RhinoDocumentGeometryWriteError(new Error(message), {
  ...unchangedReceipt.geometryVerification, writeFailed: true, documentWriteWasDispatched: true,
});
const graphReadReceipt = { source: 'rhino', documentId: 12, content: JSON.stringify({ objects: [bodyPart], wires: [] }) };
const intentReplies: Array<string | Error> = [];
beforeEach(()=>{
 intentReplies.length = 0;
 h.intent='specialized';
 h.deferStateUpdaters=false;
 const localFetch = globalThis.fetch;
 vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!/^(data|blob):/.test(url)) throw Error('Unexpected network request in offline Rhino fixture');
  return localFetch(input,init);
 });
 const storage=new Map();vi.stubGlobal('localStorage',{getItem:(k:string)=>storage.get(k)||null,setItem:(k:string,v:string)=>storage.set(k,v)});vi.stubGlobal('window',Object.assign(new EventTarget(),{setTimeout,clearTimeout}));
 h.messages.clear();h.replies.length=0;h.requests.length=0;h.invoke.mockReset();executed.mockReset();executed.mockImplementation(async()=>({source:'rhino',content:'{"hits":[]}'}));
 const transport = createRhinoDshWorkerTransport({
  async forward(request: DshTurnRequest) {
   if (request.requestId.startsWith('chat-intent-')) {
    const content = intentReplies.shift() ?? h.intent;
    if (content instanceof Error) throw content;
    return { content, toolCalls:[] };
   }
   h.requests.push(request);
   const next = await h.replies.shift();
   if (!next) throw Error('Unexpected extra model request');
   if (next instanceof Error) throw next;
   return typeof next === 'function' ? next(request) : next;
  },
  fallback(command: string, args: Record<string,any>) {
  const verification = syntheticVerificationFixture(command, args); if (verification) return verification;
  if (command === 'desktop_harness_capability' && args.request.operation === 'interaction_schema') {
    return { name: 'ask_user_question', parameters: { type:'object', properties:{ questions:{ type:'array' } } } };
  }
  if(command==='chat_list_messages')return {messages:[...h.messages.values()],hasMore:false};
  if(command==='chat_upsert_message'){h.messages.set(args.message.id,args.message);return args.message;}
  if(command==='chat_upsert_conversation')return args.conversation;
  if(command==='chat_upsert_tool_call')return args.call;
  if(command==='github_skills_request')return [];
  return null;
  },
 });
 h.invoke.mockImplementation(transport.invoke);
});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();});
const last=()=>[...h.messages.values()].filter(message=>message.role==='assistant').slice(-1)[0]!;
const explanation = { content:'来自模型的说明。', toolCalls:[] };
const expectRhinoFailureDiagnosis = (originalRounds: number, failedTool: string, question: string, extraRounds = 0) => {
  expect(h.requests).toHaveLength(originalRounds + 1 + extraRounds);
  const diagnostic = h.requests[originalRounds];
  const turns = h.invoke.mock.calls.filter(([cmd, args]) =>
    cmd === 'desktop_dsh_turn' && !args.request.requestId.startsWith('chat-intent-')).map(([, args]) => args);
  expect(turns).toHaveLength(1);
  expect(diagnostic.requestId).toBe(turns[0].request.requestId + '.dsh-r' + (originalRounds + 1));
  expect(diagnostic.model).toBe(h.requests[0].model);
  expect(diagnostic.tools.length).toBeGreaterThan(0);
  expect(diagnostic.messages).toContainEqual(expect.objectContaining({ role: 'user', content: question }));
  const failedCall = diagnostic.messages.at(-2).tool_calls.at(-1);
  expect(failedCall.function.name).toBe(failedTool);
  const receipt = diagnostic.messages.at(-1);
  expect(receipt).toMatchObject({ role: 'tool', tool_call_id: failedCall.id });
  expect(JSON.parse(receipt.content)).toMatchObject({ isError: true });
  expect(last().status).toBe('error');
  return diagnostic.messages.filter((item: { role: string }) => item.role === 'tool')
    .map((item: { content: string }) => item.content).join('\n') as string;
};
const expectAnswerWithoutActions = () => {
  expect(last()).toMatchObject({ status:'completed', ...explanation });
  const request = h.requests[h.requests.length - 1]!;
  const names = request.tools.map((t: {function: {name: string}}) => t.function.name);
  expect(names).toContain('search_tools');
  expect(names).not.toContain('rhino_native_run_python');
  expect(h.invoke.mock.calls.some(([name]) => name === 'desktop_harness_local_tool')).toBe(false);
  expect(executed).not.toHaveBeenCalled();
  return JSON.stringify(request.messages);
};

describe('Rhino conversation binding', () => {
  const workspaceId = '850182ee-efd2-4287-818f-326ff646a2f0', accountId = 'a'.repeat(64);
  const scriptId = '0123456789abcdef0123456789abcdef';
  const setupBound = async (live: boolean, permission = 'full', fault?: 'missing-video' | 'missing-frames' | 'missing-script') => {
    const invoke = h.invoke.getMockImplementation()!;
    const prepare = vi.fn(async () => { throw new Error('Unexpected new Rhino draft'); });
    const runtime = setup(undefined, {
      productProfile:'chat', conversationScope:'desktop', getActiveCanvasId:() => 'default', rhinoCanvasId:'default',
      prepareCanvasRhinoTurn:prepare, additionalTools:getRhinoTools, executeTool:withRhinoTools(executed, 'default'),
    });
    const { id } = await runtime.newConversation();
    localStorage.setItem('rhino-official-workspace-v1:' + id + ':default', JSON.stringify({workspaceId,accountId,mode:'draft'}));
    const requests: Record<string, any>[] = [];
    h.invoke.mockImplementation(async (command, args) => {
      if (command === 'desktop_harness_permission') return permission;
      if (command !== 'desktop_rhino_official_mcp') return invoke(command,args);
      expect(args).toMatchObject({ conversationId:id, workspaceId, expectedAccountId:accountId });
      const req = args.request;
      if (req.action === 'motionContext') return { objects:[] };
      requests.push(req);
      if (req.action === 'reviewState') return {
        mode:'draft', pending:true, checkpointUnconfirmed:true, beforeObjectCount:0, afterObjectCount:7, readbackObjectCount:7,
        ...(live && {liveObjectCount:7}), fileState:live ? 'matches' : 'size_mismatch', actualBytes:50, reportedBytes:40,
      };
      if (req.action === 'playback') {
        expect(Object.keys(req).sort()).toEqual(['action', 'animate', 'record']);
        const base = req.animate ? 'Rhino-motion' : 'Rhino-steps';
        const video = {
          source:'local-render', nativeRhino:true,
          media:[{ type:'video', name:base + '-123.mp4', path:'D:/results/' + base + '-123.mp4' }],
          files:fault === 'missing-script' ? [] : [{ id:scriptId, name:base + '.py', path:'D:/results/' + scriptId + '.py',
            format:'py', mimeType:'text/x-python', size:23456 }],
        };
        const frames = req.animate ? 61 : req.record && fault !== 'missing-frames' ? 12 : 2;
        return { objectCount: 2, stageCount: 2, animated: req.animate, frames,
          restored: true, geometryUnchanged: true, checkpointUnconfirmed: true,
          ...(req.record && fault !== 'missing-video' && { video }) };
      }
      throw new Error('Unexpected Rhino request');
    });
    return {runtime,requests,prepare};
  };
  it.each(['full','read_only'])('keeps %s on a host-initiated target split only',async permission=>{
    const {runtime,prepare}=await setupBound(true,permission);
    const transport=h.invoke.getMockImplementation()!;
    const permissions = new Map<string,string>();
    h.invoke.mockImplementation(async(command,args)=>{
      if(command==='desktop_harness_permission'){
        if(args.permission) permissions.set(args.conversationId,args.permission);
        return permissions.get(args.conversationId) ?? permission;
      }
      return transport(command,args);
    });
    h.intent='draft';
    h.replies.push(explanation);
    await runtime.sendMessage('另起一个独立模型。');
    expect([...permissions]).toEqual([[last().conversationId,permission]]);
    expect(prepare).toHaveBeenCalledTimes(permission==='full'?1:0);
    const blank=await runtime.newConversation();
    expect(permissions.has(blank.id)).toBe(false);
  });
  it.each([true,false])('answers colloquial status questions using only the pinned document, live=%s', async live => {
    const { runtime, requests, prepare } = await setupBound(live);
    h.intent='review';
    for (const question of ['啥情况 你模型不是建好了吗', '帮我核对一下文档里有几个对象']) {
      h.replies.push(explanation);
      await runtime.sendMessage(question);
      const messages = expectAnswerWithoutActions();
      expect(messages).toContain(question);
      expect(messages).toContain(live ? '当前有 7 个对象' : '无法实时连接');
      expect(messages).toContain('执行后有 7 个对象');
      expect(messages).toContain(live ? '内容校验值都与当时的回执一致' : '大小不符');
      if (!live) expect(messages).not.toContain('当前有 0 个对象');
    }
    expect(requests).toEqual([{action:'reviewState'},{action:'reviewState'}]);
    expect(executed).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(h.requests).toHaveLength(2);
  });
  it.each([
    ['你帮我在犀牛里回放一下建模过程', 'replay', false],
    ['让我看看刚才那个盖子是怎么开合的', 'animate', true],
    ['晃给我瞅一眼', 'animate', true],
    ['能播放一下开开合情况吗', 'animate', true],
    ['A clip of that please', 'record-motion', true],
    ['留一段能发给客户的', 'record-steps', false],
  ] as const)('retains one playable native MP4 and a separate Python attachment without rerunning a build: %s',
    async (text, intent, animate) => {
      h.intent=intent;
      const {runtime,requests,prepare}=await setupBound(true);
      await runtime.sendMessage(text);
      const answer = last();
      expect(requests).toEqual([{ action:'playback', animate, record:true }]);
      expect(answer.status).toBe('completed');
      expect(answer.content).toContain('已恢复视图');
      expect(answer.content).toContain('.py');
      if (animate) expect(answer.content).toContain('打开和合上');
      expect(answer.content).toContain('草稿保存仍未确认');
      expect(answer.toolCalls).toHaveLength(1);
      const [video] = answer.toolCalls;
      expect(video).toMatchObject({ messageId:answer.id, toolName:'local_video', status:'completed' });
      expect(h.invoke).toHaveBeenCalledWith('chat_upsert_tool_call', { call:video });
      expect(parseChatToolResult(video.resultJson)).toMatchObject({ source:'local-render', nativeRhino:true });
      const name = animate ? 'Rhino-motion-123.mp4' : 'Rhino-steps-123.mp4';
      const path = 'D:/results/' + name;
      expect(getPublishedVideoFiles(video)).toEqual([{ format:'mp4', name, path }]);
      expect(answer.toolCalls.flatMap(getGeneratedMediaFromToolCall)).toMatchObject([
        { type:'video', name, path },
      ]);
      expect(deliveredFiles(answer.toolCalls)).toMatchObject([
        { id:scriptId, format:'py', name:animate ? 'Rhino-motion.py' : 'Rhino-steps.py',
          path:'D:/results/' + scriptId + '.py', mimeType:'text/x-python', size:23456 },
      ]);
      expect(h.requests).toHaveLength(0);
      expect(prepare).not.toHaveBeenCalled();
      expect(executed).not.toHaveBeenCalled();
    });
  it('preserves the verified MP4 when the optional Python attachment was not exported', async () => {
    const {runtime, requests} = await setupBound(true, 'full', 'missing-script');
    h.intent = 'animate';
    await runtime.sendMessage('能给我看下实际动作吗');
    expect(requests).toEqual([{ action:'playback', animate:true, record:true }]);
    const answer = last();
    expect(answer.status).toBe('completed');
    expect(answer.content).toContain('未能导出交互脚本');
    expect(deliveredFiles(answer.toolCalls)).toEqual([]);
    expect(answer.toolCalls.flatMap(getPublishedVideoFiles)).toEqual([
      { format:'mp4', name:'Rhino-motion-123.mp4', path:'D:/results/Rhino-motion-123.mp4' },
    ]);
    expect(h.requests).toHaveLength(0);
    expect(executed).not.toHaveBeenCalled();
  });
  it.each([
    ['只在犀牛窗口分步演示，不要录制', 'viewport-steps', false],
    ['就在原窗口给我开合一下，不用做视频', 'viewport-motion', true],
  ] as const)('keeps playback in Rhino only when explicitly requested: %s',
    async (text, intent, animate) => {
      h.intent=intent;
      const {runtime,requests,prepare}=await setupBound(true);
      await runtime.sendMessage(text);
      expect(requests).toEqual([{ action:'playback', animate, record:false }]);
      expect(last().status).toBe('completed');
      expect(last().content).toContain('已恢复视图');
      expect(last().toolCalls).toEqual([]);
      expect(h.invoke.mock.calls.some(([cmd]) => cmd === 'chat_upsert_tool_call')).toBe(false);
      expect(h.requests).toHaveLength(0);
      expect(prepare).not.toHaveBeenCalled();
      expect(executed).not.toHaveBeenCalled();
    });
  it.each([
    ['missing-video', 'animate', '让它动一下我看看'],
    ['missing-frames', 'replay', '看看组装的过程'],
  ] as const)('does not claim success or run a substitute renderer after %s', async (fault, intent, text) => {
    const {runtime, requests, prepare} = await setupBound(true, 'full', fault);
    h.intent = intent;
    await runtime.sendMessage(text);
    expect(requests).toEqual([{ action:'playback', animate:intent === 'animate', record:true }]);
    expect(last().status).toBe('error');
    expect(last().content).toContain('RHINO_PLAYBACK_UNVERIFIED');
    expect(last().toolCalls).toEqual([]);
    expect(h.requests).toHaveLength(0);
    expect(prepare).not.toHaveBeenCalled();
    expect(executed).not.toHaveBeenCalled();
  });
  it.each(['edit', 'resume', 'inspect', 'save', 'accept'])('obeys a semantic %s decision on an elliptical turn', async route => {
    const {runtime,requests,prepare}=await setupBound(true);
    h.intent=route;
    await runtime.sendMessage('就按咱们说的办吧');
    expect(prepare).toHaveBeenCalledExactlyOnceWith(last().conversationId, '就按咱们说的办吧',
      expect.objectContaining({targetMode:'draft', useExistingWorkspace:true, inspectOnly:route==='inspect'}));
    expect(requests).toEqual([]);
    expect(executed).not.toHaveBeenCalled();
  });
  it('lets a model decline even an apparent command and never sends untrusted output to native',async()=>{
    const {runtime,requests,prepare}=await setupBound(true);
    h.intent='general';
    h.replies.push({content:'关于操作的解释。',toolCalls:[]});
    await runtime.sendMessage('用户打算说“帮我在犀牛里回放建模过程”，翻译一下。');
    expect(last().content).toContain('解释');
    h.intent='clarify';
    h.replies.push(explanation);
    await runtime.sendMessage('还有那个呢');
    expect(expectAnswerWithoutActions()).toContain('还有那个呢');
    h.intent='animate; run_python()';
    h.replies.push(explanation);
    expect(await runtime.sendMessage('晃给我瞅一眼')).toBe(true);
    expect(expectAnswerWithoutActions()).not.toContain(h.intent);
    expect(h.requests).toHaveLength(3);
    expect(prepare).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
    expect(executed).not.toHaveBeenCalled();
  });
  it.each(['replay', 'animate', 'record-motion', 'record-steps', 'viewport-motion', 'viewport-steps'])(
    'requires permission for %s but not a read-only review', async intent => {
      const {runtime,requests}=await setupBound(true,'read_only');
      h.intent=intent;
      await runtime.sendMessage('帮我在犀牛里回放建模过程');
      expect(requests).toHaveLength(0);
      expect(last().content).toContain('完全权限');
      expect(last().toolCalls).toEqual([]);
      h.intent='review';
      h.replies.push(explanation);
      await runtime.sendMessage('原文档到底有多少个对象');
      expect(requests).toEqual([{action:'reviewState'}]);
      expect(expectAnswerWithoutActions()).toContain('当前有 7 个对象');
      expect(h.requests[h.requests.length - 1]?.tools.map((t: any) => t.function.name)).not.toContain('write');
    });
});

describe('desktop semantic admission on a fresh Rhino conversation', () => {
  const intentRequests = () => h.invoke.mock.calls.filter(([cmd, args]) =>
    cmd === 'desktop_dsh_turn' && args.request.requestId.startsWith('chat-intent-')).map(([, args]) => args.request);
  const native = () => h.invoke.mock.calls.filter(([cmd]) => cmd === 'desktop_rhino_official_mcp').map(([, args]) => args);
  const lastDecision = () => JSON.parse(intentRequests().slice(-1)[0].messages.slice(-1)[0].content);
  const startupFailure = 'RHINO_OUTCOME_UNKNOWN: Rhino 启动超时或提前退出，建模未派发。';
  const setupDesktop = (failPrepare = false, restart?: {
    confirm: NonNullable<Parameters<typeof useChatRuntime>[0]['confirmRhinoRestart']>;
    startupFailure: string;
    direct3dmAvailable?: boolean;
  }) => {
    const transport = h.invoke.getMockImplementation()!;
    const requests: Record<string, unknown>[] = [];
    const target = { transport:'official-mcp', slotId:'new', pid:123, port:10501, documentId:12,
      processToken:'638000000000000000', owned:true, version:'9' };
    const afterSnapshot = { ...beforeWrite, objectCount:1, objects:[{ ...bodyPart, fingerprint:'body',
      isValid:true, isSolid:true, solidOrientation:'Outward', bboxValid:true, min:[0,0,0], max:[100,60,40] }] };
    const readback = { verified:true, ...afterSnapshot };
    h.invoke.mockImplementation(async (command, args) => {
      if (command === 'desktop_harness_permission') return 'full';
      // A normal desktop session does have window control and a local command runner.
      if (command === 'desktop_harness_computer_available' || command === 'desktop_harness_project_available') return true;
      if (command !== 'desktop_rhino_official_mcp') return transport(command, args);
      const request = args.request;
      requests.push(request);
      if (request.action === 'inspect') return restart ? {
        mode:'draft', accountId:'a'.repeat(64), target:null, closed:false, hasExistingRevision:false,
        pending:{ action:'spawnDraft' }, startupFailure:restart.startupFailure, direct3dmAvailable:restart.direct3dmAvailable ?? false,
      } : {};
      if (request.action === 'direct3dm' && restart?.direct3dmAvailable) {
        const revision = String(requests.filter(r => r.action === 'direct3dm').length);
        const id = revision.repeat(32);
        return { source:'rhino3dm', workspaceId:args.workspaceId, directPlan:request.plan, digest:revision.repeat(64),
          files:[{ id, name:'箱体.3dm', path:'C:/fixture/' + id + '.3dm', format:'3dm' }],
          readback:{ verified:true, geometryValid:true, units:'mm', objectCount:1, solidCount:1 } };
      }
      if (request.action === 'prepare') {
        if (restart && requests.filter(r => r.action === 'prepare').length === 1) throw new Error(restart.startupFailure);
        if (failPrepare) throw new Error('Rhino MCP 暂不可用');
        return { target, mode:'draft', accountId:'a'.repeat(64), context:{ identity:{ documentId:12, objectCount:0 } },
          tools:[{ name:'run_python', inputSchema:{ type:'object', properties:{ script:{ type:'string' } } } }] };
      }
      const base = { target, mode:'draft', outcome:'completed', operationId:'native-' + request.callId };
      if (request.name === 'run_python') return { ...base, toolOutcome:'completed', beforeSnapshot:beforeWrite, afterSnapshot,
        readback, checkpoint:{ ...base, operationId:base.operationId + ':checkpoint', readback },
        result:{ content:[{ type:'text', text:'created' }] } };
      if (request.action === 'exportModel') return { ...base, source:'rhino', readback,
        files:[{ id:'body', name:'body.3dm', format:'3dm', path:'C:/fixture/body.3dm' }] };
      throw new Error('Unexpected native dispatch');
    });
    const runtime = setup(undefined, {
      productProfile:'chat', conversationScope:'desktop', getActiveCanvasId:() => 'default', rhinoCanvasId:'default',
      confirmRhinoRestart:restart?.confirm,
      prepareCanvasRhinoTurn:(id, text, continuation) => liveBridge.prepareCanvasRhinoTurn(id, 'default', text, continuation),
      additionalTools:getRhinoTools, executeTool:withRhinoTools(executed, 'default'),
    });
    return { runtime, requests };
  };

  it.each(['direct', 'inspect first', 'second correction', 'missing probe', 'blank error', 'partial write', 'conflicting inspection', 'replay', 'stale verification'])(
    'returns a short live script failure to the model and checks its chosen correction (%s)', async scenario => {
      const { runtime } = setupDesktop();
      const transport = h.invoke.getMockImplementation()!;
      const target = { transport: 'official-mcp', slotId: 'pinned', pid: 123, port: 10501, documentId: 12,
        processToken: '638000000000000000', owned: false, version: '9' };
      const objects = [bodyPart, wingPart].map((part, i) => ({ ...part, geometryType: 'Rhino.Geometry.Brep',
        fingerprint: part.id, bboxValid: true, min: [0, 0, i], max: [10, 12, i + 1], isBrep: true,
        isValid: true, isSolid: true, solidOrientation: 'Outward' }));
      const initial = { ...beforeWrite, objects, objectCount: objects.length };
      const updated = { ...initial, objects: [objects[0], { ...objects[1], fingerprint: 'revised', max: [10, 14, 2] }] };
      const diagnostic = scenario === 'blank error' ? '' : "'Brep' object has no attribute 'GetNakedEdges'";
      const intermediate = scenario === 'partial write'
        ? { ...initial, objects: [objects[0], { ...objects[1], fingerprint: 'partial' }] } : initial;
      const probe = 'print(geometry.GetNakedEdges())';
      const interim = scenario === 'second correction' ? ['edges = geometry.DuplicateNakedEdgeCurves()'] : [];
      const repair = 'edges = geometry.DuplicateNakedEdgeCurves(True, True)\ndoc.Objects.Replace(part_id, revised)';
      const scripts: string[] = [];
      const actions: string[] = [];
      const result = (payload: unknown) => ({ content: [{ type: 'text', text: JSON.stringify({ payload }) }] });
      h.invoke.mockImplementation(async (command, args) => {
        if (command !== 'desktop_rhino_official_mcp') return transport(command, args);
        const request = args.request;
        if (request.action === 'prepare') {
          expect(request.mode).toBe('live');
          return { target, mode: 'live', accountId: 'a'.repeat(64), context: { identity: { documentId: 12, objectCount: 2 } },
            tools: [
              { name: 'run_python', inputSchema: { type: 'object', properties: { script: { type: 'string' } } } },
              { name: 'get_context', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
            ] };
        }
        const base = { target, mode: 'live', outcome: 'completed', operationId: 'native-' + request.callId };
        actions.push(request.name ?? request.action);
        if (request.name === 'get_context') {
          const conflict = scripts.length === 1 ? scenario === 'conflicting inspection' : scenario === 'stale verification';
          return { ...base, result: result({ document: { objectCount: conflict ? 1 : 2 } }) };
        }
        if (request.name !== 'run_python') throw Error('Unexpected native dispatch');
        scripts.push(request.args.script);
        const failed = scripts.length <= 1 + interim.length;
        const afterSnapshot = failed ? scenario === 'missing probe' ? undefined : intermediate : updated;
        return { ...base, toolOutcome: 'completed', beforeSnapshot: failed ? initial : intermediate, afterSnapshot,
          result: result(failed ? { error: 'Failed', message: scripts.length === 1 ? diagnostic : 'Missing two arguments' } : { stdout: 'revised' }) };
      });
      const inspect = scenario === 'inspect first' || scenario === 'missing probe' || scenario === 'conflicting inspection';
      const blocked = ['conflicting inspection', 'replay'].includes(scenario);
      intentReplies.push('live');
      h.replies.push(call('probe', { script: probe }, 'rhino_native_run_python'));
      if (inspect) h.replies.push(call('inspect', {}, 'rhino_native_get_context'));
      if (interim.length) h.replies.push(call('interim', { script: interim[0] }, 'rhino_native_run_python'));
      h.replies.push(call('fix', { script: scenario === 'replay' ? probe : repair }, 'rhino_native_run_python'));
      if (!blocked) h.replies.push(call('verify', {}, 'rhino_native_get_context'));
      h.replies.push({ content: '已修改。', toolCalls: [] }, explanation);
      await runtime.sendMessage('在当前打开的 Rhino 文档里修改支架，保留底座，不要导出文件。');
      const answer = last();
      expect(scripts, answer.content).toEqual(blocked ? [probe] : [probe, ...interim, repair]);
      expect(actions).toEqual(['run_python', ...(inspect ? ['get_context'] : []),
        ...interim.map(() => 'run_python'), ...(!blocked ? ['run_python', 'get_context'] : [])]);
      if (interim.length) {
        const second = h.requests[2].messages.at(-1);
        expect(second).toMatchObject({ role: 'tool', tool_call_id: 'interim' });
        expect(JSON.parse(second.content)).toMatchObject({ isError: true,
          output: { error: expect.any(String), geometryVerification: { writeFailed: true,
            unchangedLiveTarget: target, status: 'no_geometry_change', documentChanged: false, unchangedCount: 2 } } });
      }
      const received = JSON.parse(h.requests[1].messages.at(-1).content).output;
      expect(received.error).toContain(diagnostic || '没有附上异常说明');
      if (scenario === 'missing probe' || scenario === 'partial write') {
        expect(received).not.toHaveProperty('geometryVerification');
        const failed = answer.toolCalls.find(c => c.toolName === 'rhino_native_run_python');
        expect(received.terminalScriptFailure).toMatchObject({ toolCallId: failed?.id, target,
          documentState: scenario === 'missing probe' ? 'unverified' : 'changed' });
        if (scenario === 'partial write') expect(received.terminalScriptFailure.changedCount).toBe(1);
      }
      else expect(received.geometryVerification).toMatchObject({ status: 'no_geometry_change', unchangedLiveTarget: target,
        unchangedCount: 2, writeFailed: true, documentChanged: false });
      expect(answer.status, answer.content).toBe(blocked || scenario === 'stale verification' ? 'error' : 'completed');
      if (answer.status === 'error') expect(answer.content).not.toContain('已修改。');
      const correction = answer.toolCalls.filter(c => c.toolName === 'rhino_native_run_python')[1 + interim.length];
      if (blocked) {
        expect(JSON.parse(correction.resultJson!)).toMatchObject({ kind: 'dsh_rhino_guard', dispatched: false });
      } else if (scenario !== 'stale verification') {
        expect(JSON.parse(correction.resultJson!)).toMatchObject({ officialTarget: target,
          geometryVerification: { status: 'passed', changedCount: 1, unchangedCount: 1 } });
        expect(h.invoke.mock.calls.filter(([command, args]) => command === 'desktop_dsh_turn'
          && !args.request.requestId.startsWith('chat-intent-'))).toHaveLength(1);
        expect(answer.content).not.toContain('无法确认');
      }
    });

  it('uses project-scoped calculations in an authorized independent draft without treating them as a Rhino write', async () => {
    const { runtime, requests } = setupDesktop();
    const transport = h.invoke.getMockImplementation()!;
    const calculations: unknown[] = [];
    h.invoke.mockImplementation(async (command, args) => {
      if (command === 'desktop_harness_capability' && args.request?.operation === 'product_office_catalog') {
        return { projectRevision: 'project-1', accountId:'a'.repeat(64),
          tools: ['run_command','write','present','document_convert','inspect_cad'].map(name => ({
            provider:'dsh-native', name, requiredLevel: ['present','inspect_cad'].includes(name) ? 'read' : 'write',
            description: name, parameters: {type:'object',properties:{command:{type:'string'}}},
          })) };
      }
      if (command === 'desktop_harness_capability' && args.request?.operation === 'product_office_execute') {
        calculations.push(args.request);
        return { kind:'completed', exitCode:0, stdout:'9', stderr:'' };
      }
      return transport(command,args);
    });
    intentReplies.push('draft');
    h.replies.push(call('calculate', {command:'python -c "print(3**2)"'}, 'run_command'),
      call('build', { script: 'doc.Objects.AddBrep(body)' }, 'rhino_native_run_python'),
      {content:'已完成建模。',toolCalls:[]});
    await runtime.sendMessage('用 Rhino 9 在全新独立草稿建模，交付 3DM。');
    const tools = h.requests[0].tools.map((t: {function: {name: string}}) => t.function.name);
    expect(tools).toContain('run_command');
    expect(tools).toContain('inspect_cad');
    expect(tools).not.toContain('present');
    expect(tools).not.toContain('document_convert');
    expect(calculations).toEqual([expect.objectContaining({name:'run_command',projectRevision:'project-1'})]);
    expect(requests.filter(r => r.name === 'run_python')).toHaveLength(1);
    expect(requests.filter(r => r.action === 'exportModel')).toHaveLength(1);
    expect(last().status, last().content).toBe('completed');
  });

  it('accepts a mid-modeling correction before an obsolete script can run and continues on the bound document', async () => {
    const { runtime, requests } = setupDesktop();
    const applied = vi.fn();
    const correction = '改成圆角，先告诉我会怎么改。';
    const { id } = await runtime.newConversation();
    intentReplies.push('draft');
    let release!: (result: DshTestModelResult) => void;
    h.replies.push(new Promise(resolve => { release = resolve; }),
      { ...call('revised', {script: 'doc.Objects.AddBrep(rounded)'}, 'rhino_native_run_python'), content:'我会在边缘添加圆角。' },
      {content:'已完成建模。',toolCalls:[]});
    const task = runtime.sendMessage('用 Rhino 9 在全新独立草稿建模，交付 3DM。');
    await vi.waitFor(() => expect(h.requests).toHaveLength(1));
    const accepted = await runtime.insertIntoActiveTurn(id, 'revise', correction, applied);
    release(call('obsolete', {script: 'doc.Objects.AddBrep(sharp)'}, 'rhino_native_run_python'));
    await task;
    expect(accepted).toBe(true);
    expect(applied).toHaveBeenCalledOnce();
    expect(h.requests).toHaveLength(3);
    expect(h.requests[1].messages.at(-1)).toEqual({role:'user', content:correction});
    expect(h.requests[1].messages.at(-2).content).toContain('pending_steering');
    expect(h.requests[2].messages.filter((m: any) => m.content === correction)).toHaveLength(1);
    expect(requests.filter(r => r.name === 'run_python')).toHaveLength(1);
    expect(JSON.stringify(requests)).not.toContain('AddBrep(sharp)');
    expect(last().status, last().content).toBe('completed');
    expect(last().thinkingSteps?.some(s => s.detail?.includes('在边缘添加圆角'))).toBe(true);
  });

  it.each([0, 1])('can resume an older interrupted save in the same workspace with %i objects', async count => {
    const { runtime, requests } = setupDesktop();
    const transport = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (cmd, args) => {
      const result = await transport(cmd, args);
      if (cmd !== 'desktop_rhino_official_mcp') return result;
      const { request } = args;
      if (request.action === 'prepare' && request.useExistingWorkspace) return {
        ...result, hasExistingRevision: true, verifiedLiveDraft: true, context: {
          identity: { documentId: 12, objectCount: count }, checkpointWarning: '副本未核验，原文档已重新核对。' },
      };
      if (request.name !== 'run_python') return result;
      if (requests.filter(r => r.name === 'run_python').length === 1) return {
        ...result, afterSnapshot: count ? result.afterSnapshot : result.beforeSnapshot,
        outcome: 'unknown', error: { code: 'RHINO_CHECKPOINT_UNCONFIRMED',
          message: 'Rhino 草稿大小不一致，回执为 910 字节，磁盘文件为 1783 字节。' },
      };
      if (!count) return result;
      const previous = result.afterSnapshot;
      return { ...result, beforeSnapshot: previous,
        afterSnapshot: { ...previous, objects: [{ ...previous.objects[0], fingerprint: 'updated' }] } };
    });
    intentReplies.push('draft', 'review', 'resume');
    h.replies.push(call('original', { script: 'doc.Objects.AddBrep(body)' }, 'rhino_native_run_python'),
      { content: '草稿待核对。', toolCalls: [] });
    await runtime.sendMessage('在犀牛独立草稿建一个曲面模型。');
    const workspace = native()[0].workspaceId;
    expect(last().status).toBe('error');
    const script = count ? 'doc.Objects.Replace(part, revised)' : 'doc.Objects.AddBrep(revised)';
    h.replies.push(call('refine', { script }, 'rhino_native_run_python'),
      { content: '已更新。', toolCalls: [] });
    await runtime.sendMessage(count ? '文件大小不同是公司的加密导致的，接着做就行。' : '继续做啊');
    expect(requests.filter(r => r.action === 'prepare').map(r => r.useExistingWorkspace)).toEqual([false, true]);
    expect(native().every(a => a.workspaceId === workspace)).toBe(true);
    expect(requests.filter(r => r.name === 'run_python').map(r => r.args)).toEqual([
      { script: 'doc.Objects.AddBrep(body)' }, { script }]);
    expect(last().status, last().content).toBe('completed');
  });

  it.each([true, false])('returns file verification warnings to the model, allows the next edit and independently checks export (%s)', async verified => {
    const { runtime, requests } = setupDesktop();
    const transport = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (cmd, args) => {
      const result = await transport(cmd, args);
      if (cmd !== 'desktop_rhino_official_mcp') return result;
      if (args.request.name === 'run_python') {
        const edit = requests.filter(r => r.name === 'run_python').length === 2;
        const previous = result.afterSnapshot;
        const after = edit ? { ...previous, objects: [{ ...previous.objects[0], fingerprint: 'refined' }] } : previous;
        return { ...result, beforeSnapshot: edit ? previous : result.beforeSnapshot, afterSnapshot: after,
          checkpoint: { ...result.checkpoint, hostVerified: false },
          checkpointWarning: { code: 'RHINO_CHECKPOINT_FILE_UNVERIFIED', hostVerified: false, reportedBytes: 901, hostBytes: 2800 } };
      }
      if (args.request.action === 'exportModel' && !verified) throw Error('未核实交付副本');
      return result;
    });
    intentReplies.push('draft');
    h.replies.push(call('build', { script: 'doc.Objects.AddBrep(body)' }, 'rhino_native_run_python'),
      call('adapt', { script: 'doc.Objects.Replace(part, revised)' }, 'rhino_native_run_python'),
      { content: '已经修改。', toolCalls: [] });
    await runtime.sendMessage('在犀牛独立草稿做一个曲面模型，交付 3dm。');
    expect(JSON.parse(h.requests[1].messages.at(-1).content)).toMatchObject({
      checkpointWarning: { hostVerified: false, reportedBytes: 901, hostBytes: 2800, message: expect.stringContaining('继续任务') },
      geometryVerification: { addedCount: 1 } });
    expect(requests.filter(r => r.name === 'run_python').map(r => r.args)).toEqual([
      { script: 'doc.Objects.AddBrep(body)' }, { script: 'doc.Objects.Replace(part, revised)' }]);
    expect(requests.filter(r => r.action === 'exportModel')).toHaveLength(1);
    expect(last().status, last().content).toBe(verified ? 'completed' : 'error');
    expect(deliveredFiles(last().toolCalls)).toHaveLength(verified ? 1 : 0);
  });

  it.each(['reply', 'finish_task', 'file request', 'no exporter', 'export failed', 'also STL', 'named output'] as const)(
    'waits for the native 3DM export after a verified Rhino build (%s)', async scenario => {
      const { runtime, requests } = setupDesktop();
      const transport = h.invoke.getMockImplementation()!;
      if (scenario === 'no exporter') {
        const prepare = liveBridge.prepareCanvasRhinoTurn;
        vi.spyOn(liveBridge, 'prepareCanvasRhinoTurn').mockImplementation(async (...args) =>
          Object.assign(await prepare(...args), { exportModel: undefined }));
      }
      if (scenario === 'export failed') h.invoke.mockImplementation(async (command, args) => {
        const result = await transport(command, args);
        return command === 'desktop_rhino_official_mcp' && args.request.action === 'exportModel'
          ? { ...result, readback: { verified: false } } : result;
      });
      intentReplies.push('draft');
      const summary = '已完成本轮建模。';
      h.replies.push(call('build', { script: 'doc.Objects.AddBrep(body)' }, 'rhino_native_run_python'),
        scenario === 'finish_task' ? call('finish', { summary }, 'finish_task') : { content: summary, toolCalls: [] });
      const request = scenario === 'also STL' ? '交付 3DM 和 STL' : scenario === 'named output' ? '交付 exact-name.3dm'
        : scenario === 'file request' ? '导出 .3dm 文件' : '交付 3DM';
      await runtime.sendMessage('用犀牛9在全新独立草稿里建模一下这个，' + request + '。');
      const answer = last();
      if (scenario === 'no exporter') {
        expect(answer.status).toBe('error');
        expect(answer.content).toContain('未收到所需格式的文件回执：3dm');
        expect(requests.some(r => r.action === 'exportModel')).toBe(false);
        return;
      }
      if (scenario === 'also STL' || scenario === 'named output') {
        expect(answer.status, answer.content).toBe('error');
        expect(answer.content).toContain(scenario === 'also STL' ? 'stl' : 'exact-name.3dm');
        return;
      }
      expect(requests.filter(r => r.action === 'exportModel')).toHaveLength(1);
      if (scenario === 'export failed') {
        expect(answer.status, answer.content).toBe('error');
        expect(answer.content).toContain('3DM 导出或重读未完成');
        expect(deliveredFiles(answer.toolCalls)).toHaveLength(0);
        return;
      }
      expect(answer.status, answer.content).toBe('completed');
      expect(answer.content).toContain('C:/fixture/body.3dm');
      expect(answer.content).not.toContain('工作稿');
      expect(deliveredFiles(answer.toolCalls)).toMatchObject([{ format: '3dm', path: 'C:/fixture/body.3dm' }]);
    });

  it('uses the model-selected product view on verified delivery and renders a follow-up without a second build', async () => {
    const { runtime, requests } = setupDesktop();
    const transport = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation((cmd,args) => cmd === 'chat_rhino_model_preview' ? Promise.resolve('C:/cache/studio.png') : transport(cmd,args));
    intentReplies.push('draft+product', 'exploded');
    h.replies.push(call('build', { script:'doc.Objects.AddBrep(body)' }, 'rhino_native_run_python'),
      { content:'模型已创建。', toolCalls:[] });
    await runtime.sendMessage('设计一盏适合书桌的台灯，交付 Rhino 模型');
    const model = last();
    expect(model.status, model.content).toBe('completed');
    expect(deliveredFiles(model.toolCalls)).toMatchObject([{ path:'C:/fixture/body.3dm', studioView:'product' }]);
    await runtime.sendMessage('我想看看它内部是怎么装的，静态图就行');
    expect(lastDecision().context.hasModelFile).toBe(true);
    expect(last().status, last().content).toBe('completed');
    expect(h.invoke).toHaveBeenCalledWith('chat_rhino_model_preview', {
      conversationId:model.conversationId, path:'C:/fixture/body.3dm', view:'exploded',
    });
    expect(last().toolCalls.flatMap(getGeneratedMediaFromToolCall)).toMatchObject([{ type:'image', path:'C:/cache/studio.png' }]);
    expect(requests.filter(r => r.action !== 'inspect').map(r => r.action)).toEqual(['prepare','call','exportModel']);
  });

  it.each([
    ['draft', '犀牛里做个带铰链的收纳盒'],
    ['cad', '调用犀牛帮我建模一个带结构的翻盖盒子'],
    ['general', 'Could you shape a hinged case in Rhinoceros?'],
  ])('prepares an independent document before tools when the first decision is %s', async (initial, text) => {
    const { runtime, requests } = setupDesktop();
    intentReplies.push(initial);
    if (initial !== 'draft') intentReplies.push('draft');
    h.replies.push(call('build', { script:'doc.Objects.AddBrep(body)' }, 'rhino_native_run_python'),
      { content:'模型已创建。', toolCalls:[] });
    await runtime.sendMessage(text);
    expect(requests, last()?.content).toEqual([
      { action:'prepare', mode:'draft', useExistingWorkspace:false },
      expect.objectContaining({ action:'call', name:'run_python' }),
      expect.objectContaining({ action:'exportModel' }),
    ]);
    expect(intentReplies).toHaveLength(0);
    expect(intentRequests()).toHaveLength(initial === 'draft' ? 1 : 2);
    for (const req of intentRequests()) expect(req).toMatchObject({ tools:[], usageContext:'system_internal' });
    expect(h.invoke.mock.calls.some(([cmd]) => cmd === 'desktop_harness_local_tool')).toBe(false);
    expect(last().content).toContain('C:/fixture/body.3dm');
    expect(last().status).toBe('completed');
    const tools = h.requests[0].tools.map((t: { function: { name:string } }) => t.function.name);
    expect(tools).toContain('rhino_native_run_python');
    expect(tools).not.toContain('desktop_control');
    expect(tools).not.toContain('project_terminal');
    expect(executed).not.toHaveBeenCalled();
  });

  it.each([
    ['draft', '给我用 Rhino 做一个杯子'],
    ['live', '在我已经打开的犀牛文档里建个杯子'],
  ])('returns failed %s preparation to the tool loop with the real diagnostic', async (mode, text) => {
    const { runtime, requests } = setupDesktop(true);
    intentReplies.push('general', mode);
    h.replies.push(explanation);
    await runtime.sendMessage(text);
    expect(requests).toEqual([{ action:'prepare', mode, useExistingWorkspace:false }, { action:'inspect' }]);
    expect(h.requests).toHaveLength(1);
    expect(expectAnswerWithoutActions()).toContain('Rhino MCP 暂不可用');
    expect(last().content).toBe(explanation.content);
    expect(executed).not.toHaveBeenCalled();
  });

  it.each(['full','workspace','read_only'])('allows a real directory lookup and scoped read after ambiguous routing under %s', async permission => {
    const {runtime, requests} = setupDesktop();
    const transport = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (command,args) => {
      if (command === 'desktop_harness_permission') return permission;
      if (command === 'desktop_harness_local_tool') return { entries: ['existing.txt'] };
      return transport(command,args);
    });
    intentReplies.push('clarify');
    h.replies.push(call('find',{query:'local_project'},'search_tools'),
      call('check',{operation:'list',path:'.'},'local_project'), explanation);
    await runtime.sendMessage('你看下刚才那个还在不在');
    expect(last().status, last().content).toBe('completed');
    expect(last().toolCalls.map(c=>c.status)).toEqual(['completed','completed']);
    expect(JSON.stringify(h.requests[2].messages)).toContain('existing.txt');
    expect(requests).toEqual([]);
    expect(h.invoke.mock.calls.filter(([name])=>name==='desktop_harness_local_tool')).toHaveLength(1);
  });

  it('continues discovery on a failed launch with an attached original instead of requesting standalone geometry',async()=>{
    const { runtime, requests } = setupDesktop(false, {confirm:vi.fn(), startupFailure, direct3dmAvailable:true});
    intentReplies.push('draft');
    h.replies.push(call('find',{query:'desktop_control'},'search_tools'),
      call('check',{operation:'list_apps'},'desktop_control'),explanation);
    await runtime.sendMessage('请在指定的软件里修改附件，先检查连接。',[{id:'original', type:'file', path:'C:/fixture/original.step'}]);
    expect(last().status, last().content).toBe('completed');
    expect(JSON.stringify(h.requests[0].messages)).toContain('Rhino 启动超时或提前退出');
    expect(h.invoke.mock.calls.filter(([name])=>name==='desktop_harness_local_tool')).toHaveLength(1);
    expect(requests.filter(r=>r.action!=='inspect')).toEqual([{action:'prepare',mode:'draft',useExistingWorkspace:false}]);
  });

  it('preserves manual skill context when the model initially sees generic CAD', async () => {
    const { runtime, requests } = setupDesktop(true);
    const { id } = await runtime.newConversation();
    selectChatSkill(id, RHINO_MODELING_SKILL_ID);
    intentReplies.push('cad', 'draft');
    h.replies.push(explanation);
    await runtime.sendMessage('给这款收纳盒做个带开合机构的立体款');
    expect(requests[0]).toEqual({ action:'prepare', mode:'draft', useExistingWorkspace:false });
    expect(h.requests).toHaveLength(1);
    expect(expectAnswerWithoutActions()).toContain('未能确认 Rhino 文档连接');
    expect(last().content).toBe(explanation.content);
    expect(executed).not.toHaveBeenCalled();
  });

  it('keeps a failed launch, a status question, another topic and an explicitly confirmed retry in one chat', async () => {
    const confirm = vi.fn(async (_id: string, _signal: AbortSignal) => true);
    const { runtime, requests } = setupDesktop(false, { confirm, startupFailure });
    const original = '用犀牛建一个带铰链的收纳盒';
    intentReplies.push('draft', 'review', 'general', 'resume');
    h.replies.push(explanation);
    await runtime.sendMessage(original);
    const { conversationId } = last();
    const firstWorkspace = native()[0].workspaceId;
    expect(last()).toMatchObject({ status:'completed', toolCalls:[] });
    expect(requests.slice(0, 2).map(r => r.action)).toEqual(['prepare', 'inspect']);
    expect(h.requests).toHaveLength(1);
    expect(expectAnswerWithoutActions()).toContain('Rhino 启动超时或提前退出');
    expect(last().content).toBe(explanation.content);
    expect(confirm).not.toHaveBeenCalled();

    h.replies.push(explanation);
    await runtime.sendMessage('所以刚才卡在哪里了？');
    const facts = expectAnswerWithoutActions();
    expect(facts).toContain('Rhino 启动超时或提前退出');
    expect(facts).toContain('未确认绑定文档，建模未派发');
    expect(last().conversationId).toBe(conversationId);
    expect(confirm).not.toHaveBeenCalled();

    h.replies.push({ content:'月亮反射阳光。', toolCalls:[] });
    await runtime.sendMessage('月亮为什么会发光？');
    expect(last()).toMatchObject({ conversationId, status:'completed', content:'月亮反射阳光。', toolCalls:[] });
    expect(intentRequests()).toHaveLength(3);
    expect(h.requests).toHaveLength(3);
    expect(confirm).not.toHaveBeenCalled();
    expect(native().every(a => a.workspaceId === firstWorkspace)).toBe(true);
    expect(requests.slice(1).every(r => r.action === 'inspect')).toBe(true);

    h.replies.push(call('build', { script:'doc.Objects.AddBrep(body)' }, 'rhino_native_run_python'),
      { content:'模型已创建。', toolCalls:[] });
    await runtime.sendMessage('回到刚才那个收纳盒，按原要求再试一次吧');
    expect(intentReplies).toHaveLength(0);
    expect(intentRequests()).toHaveLength(4);
    const decision = lastDecision();
    expect(decision.context).toMatchObject({ binding:'none', startupFailure:'RHINO_STARTUP_TIMEOUT' });
    expect(decision.previousMessages).toContainEqual(expect.objectContaining({ role:'user', text:original }));
    expect(confirm).toHaveBeenCalledExactlyOnceWith(conversationId, expect.any(AbortSignal));
    const launches = native().filter(a => a.request.action === 'prepare');
    expect(launches).toHaveLength(2);
    expect(launches[1]).toMatchObject({ conversationId, expectedAccountId:'a'.repeat(64),
      request:{ action:'prepare', mode:'draft', useExistingWorkspace:false } });
    expect(launches[1].workspaceId).not.toBe(firstWorkspace);
    const retryIndex = h.invoke.mock.calls.findIndex(([, args]) => args === launches[1]);
    expect(confirm.mock.invocationCallOrder[0]).toBeLessThan(h.invoke.mock.invocationCallOrder[retryIndex]);
    expect(native().filter(a => a.request.action === 'inspect').every(a => a.workspaceId === firstWorkspace)).toBe(true);
    expect(native().slice(-2).every(a => a.workspaceId === launches[1].workspaceId)).toBe(true);
    expect(native().every(a => a.conversationId === conversationId)).toBe(true);
    expect(requests.filter(r => r.action !== 'inspect').map(r => r.action)).toEqual(['prepare', 'prepare', 'call', 'exportModel']);
    expect(h.invoke.mock.calls.some(([cmd]) => cmd === 'desktop_harness_local_tool')).toBe(false);
    expect(executed).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ conversationId, status:'completed', content:expect.stringContaining('C:/fixture/body.3dm') });
  });

  it('creates a verified 3DM after a failed launch and edits its saved parameters on the same workspace without relaunching', async () => {
    const confirm = vi.fn(async () => true);
    const { runtime, requests } = setupDesktop(false, { confirm, startupFailure, direct3dmAvailable:true });
    const first = { units:'mm', objects:[{ type:'box', size:[10,20,30] }] };
    const edited = { units:'mm', objects:[{ type:'box', size:[10,20,45] }] };
    const response = (plan: typeof first) => ({ content:JSON.stringify({ plan, description:'设计说明' }), toolCalls:[] });
    intentReplies.push('draft', 'edit');
    h.replies.push(response(first), response(edited));
    await runtime.sendMessage('用犀牛给我建一个 10×20×30 毫米的长方体');
    const original = last();
    const { conversationId } = original;
    const { workspaceId } = native()[0];
    expect(original.status, original.content).toBe('completed');
    expect(original.content).toContain('设计说明');
    expect(original.toolCalls).toMatchObject([{ toolName:'rhino_headless_export', status:'completed' }]);
    expect(deliveredFiles(original.toolCalls)).toMatchObject([{ id:'1'.repeat(32), format:'3dm', directPlan:first }]);
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]).toMatchObject({ usageContext:'chat', tools:[] });
    expect(requests.filter(r => r.action !== 'inspect')).toEqual([
      { action:'prepare', mode:'draft', useExistingWorkspace:false }, { action:'direct3dm', plan:first },
    ]);

    await runtime.sendMessage('把刚交付的那个再加高到 45 毫米，其余不变');
    expect(last().status, last().content).toBe('completed');
    expect(last().conversationId).toBe(conversationId);
    expect(last().content).toContain('另存新版本');
    expect(deliveredFiles(last().toolCalls)).toMatchObject([{ id:'2'.repeat(32), format:'3dm', directPlan:edited }]);
    expect(intentReplies).toHaveLength(0);
    expect(intentRequests()).toHaveLength(2);
    expect(lastDecision().context.directModel).toBe(true);
    expect(h.requests).toHaveLength(2);
    expect(h.requests[1]).toMatchObject({ usageContext:'chat', tools:[] });
    expect(h.requests[1].messages).toContainEqual(expect.objectContaining({
      role:'system', content:expect.stringContaining(JSON.stringify(first)),
    }));
    expect(requests.filter(r => r.action !== 'inspect').map(r => r.action)).toEqual(['prepare', 'direct3dm', 'direct3dm']);
    const exports = native().filter(a => a.request.action === 'direct3dm');
    expect(exports[1].request).toEqual({ action:'direct3dm', plan:edited, previous:{ id:'1'.repeat(32), digest:'1'.repeat(64) } });
    expect(exports.every(a => a.expectedAccountId === 'a'.repeat(64))).toBe(true);
    expect(native().every(a => a.conversationId === conversationId && a.workspaceId === workspaceId)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(executed).not.toHaveBeenCalled();
    expect(h.invoke.mock.calls.some(([cmd]) => cmd === 'desktop_harness_local_tool')).toBe(false);
  });

  it.each(['cad', 'clarify', new Error('Offline target reviewer')])('keeps an unresolved decision (%s) out of desktop automation', async review => {
    const { runtime, requests } = setupDesktop();
    intentReplies.push('cad', review);
    h.replies.push(explanation);
    await runtime.sendMessage('调用犀牛给我弄个模型');
    expect(intentReplies).toHaveLength(0);
    expect(requests).toEqual([]);
    expect(h.requests).toHaveLength(1);
    expect(expectAnswerWithoutActions()).toContain('调用犀牛给我弄个模型');
    expect(executed).not.toHaveBeenCalled();
  });

  it('answers ordinary desktop messages without a second model or a tool lookup, retaining discovery', async () => {
    const { runtime } = setupDesktop();
    for (const text of ['你好', '给我讲个笑话', '简短一点']) {
      h.replies.push({ content: '好的。', toolCalls: [] });
      await runtime.sendMessage(text);
      expect(last().toolCalls).toEqual([]);
    }
    expect(intentRequests()).toHaveLength(0);
    expect(h.requests).toHaveLength(3);
    expect(h.invoke.mock.calls.some(([command]) => command === 'github_skills_request')).toBe(false);
    expect(h.requests.every(request => request.tools.some((t: any) => t.function.name === 'search_tools'))).toBe(true);
  });

  it('passes the requested screenshot and preceding conversation directly to the main model, then continues', async () => {
    const { runtime, requests } = setupDesktop();
    const ask = '请把脚本控制台的输出截图发给我。';
    intentReplies.push('general');
    h.replies.push({ content:ask, toolCalls:[] }, { content:'截图显示桥接服务已启动，尚未取得工具响应。', toolCalls:[] }, explanation);
    await runtime.sendMessage('测试一下渲染器连接状态');
    expect(last().content).toContain(ask);
    await runtime.sendMessage('', [{ id:'received', type:'image', path:'capture.png' }]);
    expect(intentRequests()).toHaveLength(0);
    expect(h.requests).toHaveLength(2);
    const request = h.requests[1];
    expect(request).toMatchObject({ usageContext:'chat' });
    expect(request.tools.map((t: any) => t.function.name)).toContain('search_tools');
    expect(JSON.stringify(request.messages)).toContain(ask);
    expect(request.messages.at(-1).content).toContainEqual(expect.objectContaining({ type:'image_url' }));
    expect(last().content).toContain('桥接服务已启动');
    await runtime.sendMessage('那接下来怎么查？');
    expect(last().content).toBe(explanation.content);
    expect(requests).toEqual([]);
  });

  it('keeps unrelated desktop tools available when a Rhino skill was previously selected', async () => {
    const { runtime, requests } = setupDesktop();
    const { id } = await runtime.newConversation();
    selectChatSkill(id, RHINO_MODELING_SKILL_ID);
    intentReplies.push('general');
    h.replies.push({ content:'已切换话题。', toolCalls:[] });
    await runtime.sendMessage('请看看记事本有没有打开');
    expect(intentReplies).toHaveLength(0);
    expect(intentRequests()).toHaveLength(1);
    expect(requests).toEqual([]);
    const tools = h.requests[0].tools.map((t: {function: {name: string}}) => t.function.name);
    expect(tools).toContain('desktop_control');
    expect(tools).not.toContain('rhino_native_run_python');
  });

  it('retains normal discovery during a discussion without automatically dispatching tools', async () => {
    const { runtime, requests } = setupDesktop();
    intentReplies.push('general', 'general');
    h.replies.push({ content: '可以说明原理。', toolCalls: [] });
    await runtime.sendMessage('介绍一下 Rhino 装配动画的工作原理');
    expect(intentReplies).toHaveLength(0);
    const tools = h.requests[0].tools.map((t: {function: {name: string}}) => t.function.name);
    expect(tools).toContain('desktop_control');
    expect(tools).toContain('local_project');
    expect(h.invoke.mock.calls.some(([name]) => name === 'desktop_harness_local_tool')).toBe(false);
    expect(requests).toEqual([]);
  });

  it('allows window inspection without a document and lets the model recover from unbound input', async () => {
    const { runtime, requests } = setupDesktop();
    intentReplies.push('general');
    const appId = 'D:/Program Files/Rhino 9/System/Rhino.exe';
    h.replies.push(call('window', { operation: 'list_windows', appId }, 'desktop_control'),
      call('input', { operation: 'click', appId, windowId:'12', x:1, y:2 }, 'desktop_control'), explanation);
    await runtime.sendMessage('现在是什么情况');
    expect(last().status).toBe('completed');
    expect(last().toolCalls[1]).toMatchObject({status:'error',resultJson:expect.stringContaining('未绑定 Rhino 文档')});
    expect(JSON.stringify(h.requests[2].messages)).toContain('窗口输入未发送');
    expect(requests).toEqual([]);
    expect(h.invoke.mock.calls.filter(([name])=>name==='desktop_harness_local_tool')).toMatchObject([
      ['desktop_harness_local_tool', {args:{operation:'list_windows'}}],
    ]);
    expect(executed).not.toHaveBeenCalled();
  });

  it.each(['“调用犀牛帮我建模”用英语怎么说？', '不要用 Rhino 操作任何文档，讲讲铰链原理。'])(
    'does not treat an application name as authorization: %s', async text => {
      const { runtime, requests } = setupDesktop();
      h.intent = 'general';
      h.replies.push({ content:'仅作解释。', toolCalls:[] });
      await runtime.sendMessage(text);
      expect(last().content).toContain('仅作解释');
      expect(requests).toEqual([]);
      expect(executed).not.toHaveBeenCalled();
    });
});

describe('fresh desktop Rhino target admission',()=>{
 it.each(['allow', 'decline', 'still blocked', 'untrusted'] as const)('only resumes the blocked Rhino preparation with explicit permission (%s)', async mode => {
  const transport = h.invoke.getMockImplementation()!;
  let permission = 'workspace';
  h.invoke.mockImplementation(async (command, args) => {
   if (command === 'desktop_harness_permission') return permission = args.permission ?? permission;
   return transport(command, args);
  });
  const confirmFullPermission = vi.fn(async () => {
   expect(h.requests).toHaveLength(0);
   expect(permission).toBe('workspace');
   return mode !== 'decline';
  });
  const prepareCanvasRhinoTurn = vi.fn(async () => {
   if (mode === 'untrusted') throw new Error('需要完全权限');
   if (permission !== 'full' || mode === 'still blocked') throw new workspacePermission.FullPermissionRequired('运行 Rhino 脚本需要完全权限。');
   return { context: '{}', documentName: 'QA', release: vi.fn() };
  });
  const runtime = setup(undefined, { productProfile: 'chat', conversationScope: 'desktop', confirmFullPermission, prepareCanvasRhinoTurn });
  const prompt = '请用 Rhino 9 在独立草稿里按两张参考图建模这把黄绿色剃须刀。建好后用透视图和侧视图对照参考图检查。';
  h.replies.push({ content: '尚未建模。', toolCalls: [] });
  await runtime.sendMessage(prompt, ['front','side'].map(id => ({ id, type: 'image' as const, path: id + '.png' })));
  expect(confirmFullPermission).toHaveBeenCalledTimes(mode === 'untrusted' ? 0 : 1);
  expect(prepareCanvasRhinoTurn).toHaveBeenCalledTimes(permission === 'full' ? 2 : 1);
  expect(h.requests).toHaveLength(mode === 'allow' ? 1 : 0);
  expect([...h.messages.values()].filter(m => m.role === 'user')).toHaveLength(1);
  if (mode === 'allow') {
   expect(prepareCanvasRhinoTurn.mock.calls[1]).toEqual(prepareCanvasRhinoTurn.mock.calls[0]);
   expect(JSON.stringify(h.requests[0].messages)).toContain('reference-fixture');
  } else expect(last().status).toBe('error');
 });
 it.each(['请连接 Figma MCP', '请修改当前 Blender 场景中的模型'])('lets the model choose whether it needs more permission for %s', async request => {
  const confirmFullPermission = vi.fn(async () => false);
  h.replies.push(explanation);
  await setup(undefined, { productProfile: 'chat', conversationScope: 'desktop', confirmFullPermission }).sendMessage(request);
  expect(confirmFullPermission).not.toHaveBeenCalled();
  expect(h.requests[0].tools.map((t: any) => t.function.name)).toContain('request_full_permission');
  expect(last().content).toBe(explanation.content);
 });
 it.each(['检查已配置 MCP 当前的连接和可用性。','如何安装 Figma MCP？','用本机 Blender 在新场景建模剃须刀，不改动已有文件。'])('avoids unnecessary permission prompts for %s', async request => {
  const confirmFullPermission = vi.fn(async () => false);
  h.replies.push({ content: '已收到。', toolCalls: [] });
  await setup(undefined, { productProfile: 'chat', conversationScope: 'desktop', confirmFullPermission }).sendMessage(request);
  expect(confirmFullPermission).not.toHaveBeenCalled();
  expect(h.requests.length).toBeGreaterThan(0);
 });
 it.each([
  ['chat', RHINO_MODELING_SKILL_ID, '帮我建一个有艺术感的杯子'],
  ['chat', RHINO_DESIGN_SOP_SKILL_ID, '帮我建个有艺术感的杯子'],
  ['canvas', RHINO_MODELING_SKILL_ID, '做一个有艺术感的杯子'],
  ['canvas', RHINO_DESIGN_SOP_SKILL_ID, '给我建一个带把手的杯子'],
 ] as const)('uses the manually chosen %s %s for %s without a project or typed engine name', async (productProfile, skillId, text) => {
  const transport = h.invoke.getMockImplementation()!;
  const target = { transport: 'official-mcp', slotId: 'cup', pid: 123, port: 10501, documentId: 12,
   processToken: '638000000000000000', owned: true, version: '9' };
  const operations: string[] = [];
  h.invoke.mockImplementation(async (command, args) => {
   if (command === 'desktop_harness_permission') return 'full';
   if (command !== 'desktop_rhino_official_mcp') return transport(command, args);
   operations.push(args.request.action);
   if (args.request.action === 'prepare') {
    expect(h.requests).toHaveLength(0);
    expect(args.request).toEqual({ action: 'prepare', mode: 'draft', useExistingWorkspace: false });
    return { target, accountId: 'a'.repeat(64), mode: 'draft', context: { identity: { documentId: 12, objectCount: 0 } },
     tools: [
      { name: 'run_python', inputSchema: { type: 'object', properties: { script: { type: 'string' } } } },
      { name: 'get_context', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
     ] };
   }
   if (args.request.action === 'call') {
    expect(args.request.name).toBe('run_python');
    return { target, outcome: 'completed', result: { content: [{ type: 'text', text: 'cup created' }] },
     beforeSnapshot: beforeWrite, afterSnapshot: { ...beforeWrite, objectCount: 1, objects: [{ ...bodyPart, fingerprint: 'cup' }] } };
   }
   throw new Error('Unexpected action ' + args.request.action);
  });
  const runtime = setup(undefined, { productProfile, conversationScope: productProfile === 'chat' ? 'desktop' : 'canvas',
   prepareCanvasRhinoTurn: async (id, request, continuation) => ({
    ...await liveBridge.prepareCanvasRhinoTurn(id, 'cup', request, continuation), exportModel: undefined,
   }),
   additionalTools: getRhinoTools, executeTool: withRhinoTools(executed, 'cup'),
  });
  const { id } = await runtime.newConversation();
  selectChatSkill(id, skillId);
  h.replies.push(call('cup', { script: 'doc.Objects.AddBrep(cup)' }, 'rhino_native_run_python'), { content: '已建好杯子。', toolCalls: [] });
  await runtime.sendMessage(text);
  expect(operations, last().content).toEqual(['prepare', 'call']);
  expect(last().status, last().content).toBe('completed');
  const offered = h.requests[0].tools.map((tool: { function: { name: string } }) => tool.function.name);
  expect(offered).toEqual(expect.arrayContaining(['rhino_native_run_python', 'rhino_native_get_context']));
  expect(offered.filter((name: string) => name === RHINO_MODELING_SKILL_RESOURCE_TOOL)).toHaveLength(1);
  const context = (h.requests[0].messages as DshTurnRequest['messages']).map(m => String(m.content)).join('\n');
  expect(context.split(RHINO_PRODUCT_MODELING_INSTRUCTION)).toHaveLength(2);
  if (skillId === RHINO_DESIGN_SOP_SKILL_ID) expect(context).toContain('在俯视图核对宽深比');
  expect(offered).not.toContain('create_forma_model');
  expect(offered).not.toContain('inspect_cad');
  expect(h.requests[0].messages.at(-1).content).toBe(text);
  expect(executed).not.toHaveBeenCalled();
 });

 it.each([
  ['no selection', '帮我建一个有艺术感的杯子'],
  ['read only', '帮我建一个有艺术感的杯子'],
  ['planning', '帮我建一个有艺术感的杯子'],
  ['question', '如何建一个有艺术感的杯子？'],
  ['declined', '不要 Rhino，帮我建一个有艺术感的杯子'],
  ['other app', '用 Blender 帮我建一个有艺术感的杯子'],
  ['unrelated', '帮我建一个产品展示网站'],
 ])('keeps automatic Rhino admission off for %s', async (scenario, text) => {
  if (scenario === 'read only') vi.spyOn(workspacePermission, 'resolveWorkspacePermission').mockResolvedValue('read_only');
  if (scenario === 'planning') vi.spyOn(workspacePermission, 'readWorkspacePreferences').mockReturnValue({ mode: 'standard', planning: true, goal: '' });
  const prepareCanvasRhinoTurn = vi.fn();
  const runtime = setup(undefined, { productProfile: 'chat', conversationScope: 'desktop', prepareCanvasRhinoTurn });
  const { id } = await runtime.newConversation();
  if (scenario !== 'no selection') selectChatSkill(id, RHINO_MODELING_SKILL_ID);
  h.replies.push({ content: '普通回复。', toolCalls: [] });
  await runtime.sendMessage(text);
  expect(prepareCanvasRhinoTurn).not.toHaveBeenCalled();
  expect(JSON.stringify(h.requests[0].tools)).not.toContain('rhino_native_run_python');
  expect(executed).not.toHaveBeenCalled();
 });

 it('reports an unavailable Rhino host without trying another modeling engine', async () => {
  const prepareCanvasRhinoTurn = vi.fn().mockRejectedValue(new Error('Rhino MCP 暂不可用'));
  const runtime = setup(undefined, { productProfile: 'chat', conversationScope: 'desktop', prepareCanvasRhinoTurn });
  const { id } = await runtime.newConversation();
  selectChatSkill(id, RHINO_MODELING_SKILL_ID);
  await runtime.sendMessage('帮我建一个有艺术感的杯子');
  expect(prepareCanvasRhinoTurn).toHaveBeenCalledWith(id, '帮我建一个有艺术感的杯子', undefined);
  expect(last().status).toBe('error');
  expect(last().content).toContain('Rhino MCP 暂不可用');
  expect(h.requests).toHaveLength(0);
  expect(executed).not.toHaveBeenCalled();
 });

 it('resumes the same workspace and original task after a manual shorthand build', async () => {
  const prepareCanvasRhinoTurn = vi.fn(async () => ({ context: '{}', documentName: '杯子', release: vi.fn() }));
  const runtime = setup(undefined, { productProfile: 'chat', conversationScope: 'desktop', prepareCanvasRhinoTurn });
  const { id } = await runtime.newConversation();
  selectChatSkill(id, RHINO_MODELING_SKILL_ID);
  executed.mockResolvedValueOnce(writeReceipt);
  h.replies.push(call('build', { script: 'doc.Objects.AddBrep(cup)' }, 'rhino_native_run_python'),
    { content: '杯子初模已建好。', toolCalls: [] }, { content: '请说明想改哪里？', toolCalls: [] });
  await runtime.sendMessage('帮我建一个有艺术感的杯子');
  await runtime.sendMessage('继续');
  expect(prepareCanvasRhinoTurn).toHaveBeenNthCalledWith(2, id, '帮我建一个有艺术感的杯子', { requestedMajor: undefined, useExistingWorkspace: true });
 });

 it.each(['犀牛9', 'rhino9', 'rhin9'])('requests the same official Rhino 9 draft for %s before any model call', async name => {
  const transport = h.invoke.getMockImplementation()!;
  h.invoke.mockImplementation(async (command, args) => {
   if (command !== 'desktop_rhino_official_mcp') return transport(command, args);
   if (args.request.action === 'prepare') throw new Error('RHINO_PREPARATION_REJECTED');
  });
  const runtime = setup(undefined, {
   productProfile: 'chat', conversationScope: 'desktop',
   prepareCanvasRhinoTurn: (id, text, continuation) => liveBridge.prepareCanvasRhinoTurn(id, 'spheres', text, continuation),
  });
  await runtime.sendMessage(`帮我调用${name}建模一百个随机球体`);
  const native = h.invoke.mock.calls.filter(([cmd]) => cmd === 'desktop_rhino_official_mcp').map(([, args]) => args);
  expect(native.map(args => args.request)).toEqual([
   { action: 'prepare', mode: 'draft', requestedMajor: 9, useExistingWorkspace: false },
   { action: 'inspect' },
  ]);
  expect(native[1].workspaceId).toBe(native[0].workspaceId);
  expect(h.requests).toHaveLength(0);
 });

 it.each([
  ['RHINO_MCP_NUGET_UNAVAILABLE', 'NuGet', false],
  ['RHINO_MCP_BASELINE_INSPECTION_FAILED', '几何状态', false],
  ['RHINO_MCP_ENDPOINT_CHANGED', '原 Rhino 实例', false],
  ['RHINO_MCP_DOCUMENT_CHANGED', '文档已切换', false],
  ['RHINO_MCP_INSPECTION_FAILED', '只读查询已返回', false],
  ['RHINO_MCP_DOCUMENT_CHANGED', '文档已切换', true],
 ] as const)('returns official inspection failure %s (%s) inside the same turn, attempted retry=%s', async (code, reason, retry) => {
  const transport = h.invoke.getMockImplementation()!;
  const target = { transport: 'official-mcp', slotId: 's', pid: 123, port: 10501, documentId: 42,
   processToken: '638000000000000000', owned: true, version: '9' };
  const read = code === 'RHINO_MCP_INSPECTION_FAILED';
  const dispatched: string[] = [];
  h.invoke.mockImplementation(async (command, args) => {
   if (command !== 'desktop_rhino_official_mcp') return transport(command, args);
   if (args.request.action === 'prepare') return {
    accountId: 'a'.repeat(64), mode: 'draft', target, context: { identity: { documentId: 42, objectCount: 0 } },
    tools: [
     { name: 'run_python', inputSchema: { type: 'object', properties: { script: { type: 'string' } } } },
     { name: 'get_context', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    ],
   };
   if (args.request.action !== 'call') return;
   dispatched.push(args.request.name);
   return read ? { target, outcome: 'completed', inspectionFailed: true, writeBlocked: false,
    toolOutcome: 'completed', result: { content: [] }, error: { code } }
    : { target, outcome: 'rejected', toolsNotDispatched: true, error: { code, message: 'raw diagnostic' } };
  });
  const runtime = setup(undefined, {
   productProfile: 'chat', conversationScope: 'desktop', getActiveCanvasId: () => 'spheres',
   prepareCanvasRhinoTurn: (id, text, continuation) => liveBridge.prepareCanvasRhinoTurn(id, 'spheres', text, continuation),
   additionalTools: getRhinoTools, executeTool: withRhinoTools(executed, 'spheres'),
  });
  h.replies.push(read ? call('read', {}, 'rhino_native_get_context')
   : call('build', { script: 'build()' }, 'rhino_native_run_python'),
   ...(retry ? [call('retry', {}, 'rhino_native_get_context')] : []), explanation);
  const question = '帮我调用犀牛9建模一百个随机球体';
  await runtime.sendMessage(question);
  const result = last();
  const evidence = expectRhinoFailureDiagnosis(1, read ? 'rhino_native_get_context' : 'rhino_native_run_python', question, retry ? 1 : 0);
  expect(evidence).toContain(reason);
  expect(evidence).not.toContain('raw diagnostic');
  if (!read) expect(evidence).toContain('建模操作未派发');
  expect(result.content).toContain(explanation.content);
  expect(result.content).toContain(reason);
  expect(result.content).not.toMatch(/无法确认.*写入结果|raw diagnostic/);
  if (!read) expect(result.content).toContain('建模操作未派发');
  if (retry) {
    const retried = h.requests[2].messages.at(-1);
    expect(retried).toMatchObject({ role: 'tool', tool_call_id: 'retry' });
    expect(JSON.parse(retried.content)).toMatchObject({ isError: true, output: { dispatched: false } });
  }
  expect(dispatched).toEqual([read ? 'get_context' : 'run_python']);
  expect(JSON.parse(result.toolCalls[0].resultJson!)).toMatchObject({ code, dispatched: read, toolsNotDispatched: !read });
 });

 it.each(['reply', 'finish_task'])('delivers a verified official 3DM after an optional viewport failure and a context read (%s)', async terminal => {
  const transport = h.invoke.getMockImplementation()!;
  const target = { transport: 'official-mcp', slotId: 'battery', pid: 123, port: 10501, documentId: 12,
   processToken: '638000000000000000', owned: true, version: '9' };
  const camera = { boxMin: { x: -65, y: -38, z: -12 }, boxMax: { x: 65, y: 38, z: 14 }, displayMode: 'Shaded',
   target: { x: 0, y: 0, z: 0 }, cameraLocation: { x: 130, y: -150, z: 105 }, width: 900, height: 650 };
  const afterSnapshot = { ...beforeWrite, objectCount: 1, objects: [{ ...bodyPart, geometryType: 'Rhino.Geometry.Brep',
   fingerprint: 'battery', isSolid: true, isValid: true, solidOrientation: 'Outward', bboxValid: true, min: [-60,-32.5,-9], max: [60,32.5,9] }] };
  const readback = { verified: true, ...afterSnapshot };
  const file = { id: 'battery', name: 'battery.3dm', format: '3dm', path: 'C:/fixture/battery.3dm' };
  const actions: string[] = [], captures: Record<string, unknown>[] = [];
  h.invoke.mockImplementation(async (command, args) => {
   if (command === 'desktop_harness_permission') return 'full';
   if (command !== 'desktop_rhino_official_mcp') return transport(command, args);
   const request = args.request;
   actions.push(request.name ?? request.action);
   if (request.action === 'prepare') return {
    accountId: 'a'.repeat(64), mode: 'draft', target, context: { identity: { documentId: 12, objectCount: 0 } },
    tools: [
     { name: 'run_python', inputSchema: { type: 'object', properties: { script: { type: 'string' } } } },
     { name: 'get_context', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
     { name: 'get_viewport_image', inputSchema: { type: 'object', properties: {
      boxMin: { type: 'object' }, boxMax: { type: 'object' }, displayMode: { type: 'string' }, target: { type: 'object' },
      cameraLocation: { type: 'object' }, width: { type: 'integer' }, height: { type: 'integer' },
     } }, annotations: { readOnlyHint: true } },
    ],
   };
   const base = { target, mode: 'draft', outcome: 'completed', operationId: 'native-' + request.callId };
   const result = (payload: unknown) => ({ content: [{ type: 'text', text: JSON.stringify({ payload }) }] });
   if (request.name === 'run_python') return { ...base, toolOutcome: 'completed', beforeSnapshot: beforeWrite, afterSnapshot,
    readback, checkpoint: { ...base, operationId: base.operationId + ':checkpoint', readback }, result: result({ stdout: 'added' }) };
   if (request.name === 'get_viewport_image') {
    captures.push(request.args);
    throw new Error('Rhino 目标和保存路径只能由原生工作件绑定');
   }
   if (request.name === 'get_context') return { ...base, result: result({ document: { objectCount: 1, layerCount: 1 } }) };
   if (request.action === 'exportModel') return { ...base, readback, files: [file] };
   throw new Error('Unexpected Rhino request');
  });
  const runtime = setup(undefined, {
   productProfile: 'chat', conversationScope: 'desktop', getActiveCanvasId: () => 'battery',
   prepareCanvasRhinoTurn: (id, text, continuation) => liveBridge.prepareCanvasRhinoTurn(id, 'battery', text, continuation),
   additionalTools: getRhinoTools, executeTool: withRhinoTools(executed, 'battery'),
  });
  const summary = '充电宝已完成，外观已核验。';
  h.replies.push(call('build', { script: 'doc.Objects.AddBrep(battery)' }, 'rhino_native_run_python'),
   call('preview', camera, 'rhino_native_get_viewport_image'), call('inspect', {}, 'rhino_native_get_context'),
   terminal === 'finish_task' ? call('finish', { summary }, 'finish_task') : { content: summary, toolCalls: [] });
  await runtime.sendMessage('调用犀牛9帮我建模一个充电宝，要有设计感一点');
  const answer = last();
  expect(actions, answer.content).toEqual(['prepare', 'run_python', 'get_viewport_image', 'get_viewport_image', 'get_context', 'exportModel']);
  expect(captures[0]).toEqual(camera);
  expect(captures[1]).not.toHaveProperty('target');
  expect(h.requests).toHaveLength(4);
  expect(answer.status, answer.content).toBe('completed');
  expect(answer.content).toMatch(/几何已写入.*外观尚未核验/s);
  expect(answer.content).not.toContain('外观已核验');
  expect(answer.content).toContain(file.path);
  expect(answer.toolCalls).toContainEqual(expect.objectContaining({ toolName: 'rhino_native_get_viewport_image', status: 'error' }));
  expect(answer.toolCalls).toContainEqual(expect.objectContaining({ toolName: 'rhino_headless_export', status: 'completed' }));
  if (terminal === 'finish_task') {
   const finish = answer.toolCalls.find(c => c.toolName === 'finish_task');
   expect(JSON.parse(finish!.resultJson!)).toMatchObject({ incomplete: false, summary: expect.stringContaining('外观尚未核验') });
  }
 });

 it('reports the official constructor error and partial geometry without accepting a model claim or repeating the write', async () => {
  const transport = h.invoke.getMockImplementation()!;
  const target = { transport: 'official-mcp', slotId: 'cup', pid: 123, port: 10501, documentId: 12,
   processToken: '638000000000000000', owned: true, version: '9' };
  const dispatched: string[] = [];
  h.invoke.mockImplementation(async (command, args) => {
   if (command === 'desktop_harness_permission') return 'full';
   if (command !== 'desktop_rhino_official_mcp') return transport(command, args);
   if (args.request.action === 'prepare') return {
    accountId: 'a'.repeat(64), mode: 'draft', target, context: { identity: { documentId: 12, objectCount: 0 } },
    tools: [
     { name: 'run_python', inputSchema: { type: 'object', properties: { script: { type: 'string' } } } },
     { name: 'get_context', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    ],
   };
   if (args.request.action !== 'call') throw Error('Unexpected action ' + args.request.action);
   dispatched.push(args.request.name);
   const base = { target, mode: 'draft', outcome: 'completed', operationId: args.request.callId };
   const result = (payload: unknown) => ({ content: [{ type: 'text', text: JSON.stringify({ payload }) }] });
   if (args.request.name === 'get_context') return { ...base, result: result({ document: { objectCount: 3, layerCount: 5 } }) };
   return { ...base, toolOutcome: 'completed', beforeSnapshot: beforeWrite,
    afterSnapshot: { ...beforeWrite, objectCount: 3, objects: [1, 2, 3].map(i => ({ ...bodyPart, id: bodyPart.id.slice(0, -1) + i, fingerprint: 'part-' + i })) },
    checkpoint: { target, outcome: 'completed' },
    result: result({ error: 'Failed', message: 'Rhino.Geometry.Circle value cannot be converted to Rhino.Geometry.Plane in method Void .ctor(Rhino.Geometry.Plane, Double, Double)' }) };
  });
  const runtime = setup(undefined, {
   productProfile: 'chat', conversationScope: 'desktop', getActiveCanvasId: () => 'cup',
   prepareCanvasRhinoTurn: (id, text, continuation) => liveBridge.prepareCanvasRhinoTurn(id, 'cup', text, continuation),
   additionalTools: getRhinoTools, executeTool: withRhinoTools(executed, 'cup'),
  });
  h.replies.push(call('cup', { script: 'build()' }, 'rhino_native_run_python'),
   call('inspect', {}, 'rhino_native_get_context'), { content: '杯子已完成。', toolCalls: [] });
  await runtime.sendMessage('调用rhino9帮我建一个有艺术感的杯子');
  const result = last();
  expect(result.status, result.content).toBe('error');
  expect(dispatched, result.content).toEqual(['run_python', 'get_context']);
  const failed = JSON.parse(result.toolCalls[0].resultJson!);
  expect(failed.partialWriteEvidence).toMatchObject({ documentId: 12, beforeObjectCount: 0, afterObjectCount: 3, addedCount: 3 });
  expect(failed).not.toHaveProperty('geometryVerification');
  expect(result.content).toContain('需要平面（Plane）');
  expect(result.content).toContain('传入了圆（Circle）');
  expect(result.content).toContain('新增 3 个');
  expect(result.content).toContain('5 个图层');
  expect(result.content).not.toMatch(/杯子已完成|无法确认.*写入结果|原文档已切换|Void .ctor/);
 });

 it.each(['append', 'replay', 'early finish', 'premature refusal', 'wrong count', 'wrong final count', 'unverified repair', 'disabled', 'no permission'])(
  'uses a fresh context, a single bound append and independent verification for a partially built draft (%s)', async scenario => {
   const transport = h.invoke.getMockImplementation()!;
   const target = { transport: 'official-mcp', slotId: 'part', pid: 123, port: 10501, documentId: 12,
    processToken: '638000000000000000', owned: true, version: '9' };
   const snapshot = (count: number) => ({ ...beforeWrite, objectCount: count,
    objects: Array.from({length: count}, (_, i) => ({...bodyPart, id: bodyPart.id.slice(0, -1) + (i+1), fingerprint: 'part-' + i,
     geometryType: 'Rhino.Geometry.Brep', volume: 1, isSolid: true, isValid: true, bboxValid: true,
     solidOrientation: 'Outward', min: [0,0,i], max: [1,1,i+1] })) });
   const writes: Array<{callId: string; repairOf?: string; args: {script: string}}> = [];
   h.invoke.mockImplementation(async (command, args) => {
    if (command === 'desktop_harness_permission') return scenario === 'no permission' ? 'workspace' : 'full';
    if (command !== 'desktop_rhino_official_mcp') return transport(command, args);
    if (args.request.action === 'prepare') return {
     accountId: 'a'.repeat(64), mode: 'draft', target, partialRepairVersion: scenario === 'disabled' ? undefined : 1,
     context: { identity: { documentId: 12, objectCount: 0 } },
     tools: [
      { name: 'run_python', inputSchema: { type: 'object', properties: { script: { type: 'string' } } } },
      { name: 'get_context', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
     ],
    };
    const base = { target, mode: 'draft', outcome: 'completed', operationId: 'native-' + args.request.callId };
    const result = (payload: unknown) => ({ content: [{ type: 'text', text: JSON.stringify({ payload }) }] });
    if (args.request.name === 'get_context') {
     const mismatch = writes.length === 1 ? scenario === 'wrong count' : scenario === 'wrong final count';
     return { ...base, result: result({ document: { objectCount: mismatch ? 9 : writes.length + 2, layerCount: 5 } }) };
    }
    if (args.request.action === 'exportModel') return { ...base, readback: { verified: true, objectCount: 4 },
     files: [{ id: 'model', format: '3dm', path: 'C:/fixture/repaired.3dm', name: 'repaired.3dm' }] };
    if (args.request.name !== 'run_python') throw Error('Unexpected call');
    writes.push(args.request);
    const initial = writes.length === 1;
    const afterSnapshot = snapshot(initial ? 3 : 4);
    const readback = { verified: true, ...afterSnapshot };
    return { ...base, toolOutcome: 'completed', beforeSnapshot: snapshot(initial ? 0 : 3), afterSnapshot, readback,
     checkpoint: { ...base, operationId: base.operationId + ':checkpoint', readback,
      sourceState: { ...target, modifiedPreserved: true, modifiedBefore: true, modifiedAfter: true,
       pathBefore: '', pathAfter: '', pathPreserved: true } },
     repairVerified: !initial && scenario !== 'unverified repair',
     result: result(initial ? { error: 'Failed', message: 'Rhino.Geometry.Circle value cannot be converted to Rhino.Geometry.Plane in method Void .ctor(Rhino.Geometry.Plane, Double, Double)' }
      : { stdout: 'added' }) };
   });
   const runtime = setup(undefined, {
    productProfile: 'chat', conversationScope: 'desktop', getActiveCanvasId: () => 'cup',
    prepareCanvasRhinoTurn: (id, text, continuation) => liveBridge.prepareCanvasRhinoTurn(id, 'cup', text, continuation),
    additionalTools: getRhinoTools, executeTool: withRhinoTools(executed, 'cup'),
   });
   const script = 'add_part(rg.Brep.CreateFromTorus(rg.Torus(rg.Plane.WorldXY, 8, 0.4)), "Rim")';
   const run = (id: string, code: string) => call(id, { script: code }, 'rhino_native_run_python');
   h.replies.push(run('cup','build()'), call('inspect', {}, 'rhino_native_get_context'));
   if (scenario === 'replay') h.replies.push(run('replay','build()'));
   if (scenario === 'early finish') h.replies.push({ content: '接下来我会修正杯口。', toolCalls: [] });
   if (scenario === 'premature refusal') h.replies.push({ content: '无法继续建模，请确认是否补做杯口？', toolCalls: [] });
   h.replies.push(run('rim',script), call('verify', {}, 'rhino_native_get_context'), {content:'已补好杯口。',toolCalls:[]});
   await runtime.sendMessage('调用rhino9帮我建一个有艺术感的杯子');
   const answer = last();
   const allowed = !['wrong count','disabled','no permission'].includes(scenario);
   expect(writes, answer.content).toHaveLength(allowed ? 2 : 1);
   if (allowed) {
    expect(writes[1]).toMatchObject({repairOf: writes[0].callId, args: {script}});
    expect(JSON.stringify(h.requests[2].messages)).toContain('add_part');
   }
   expect(answer.status, answer.content).toBe(['append','replay','early finish','premature refusal'].includes(scenario) ? 'completed' : 'error');
  });

 it.each([RHINO_MODELING_SKILL_ID, RHINO_DESIGN_SOP_SKILL_ID])('starts a separate desktop conversation for an explicit draft after a live document and keeps %s',async skillId=>{
  const canvas='isolated-draft-canvas';
  const prepareCanvasRhinoTurn=vi.fn(async()=>({context:'{"documentId":42}', documentName:'独立草稿',release:vi.fn()}));
  const runtime=setup(undefined,{conversationScope:'desktop',prepareCanvasRhinoTurn,
    shouldForkRhinoTarget:(id,text)=>liveBridge.shouldForkRhinoTarget(id,canvas,text),getActiveCanvasId:()=>canvas});
  const previous=await runtime.newConversation('当前文档');
  const key='rhino-official-workspace-v1:'+previous.id+':'+canvas;
  const binding=JSON.stringify({workspaceId:'6dfe5f8e-cf15-4616-b59a-1ae1e8200520',mode:'live'});
  localStorage.setItem(key,binding);
  h.replies.push({content:'原文档',toolCalls:[]});
  await runtime.sendMessage('LIVE_OBJECT_FIXTURE');
  selectChatSkill(previous.id, skillId);
  h.replies.push(call('ctx', {}, 'rhino_get_context'),{content:'已读取草稿。',toolCalls:[]});
  await runtime.sendMessage('不要修改当前 Rhino 文档，请用 Rhino 在独立草稿中建模一个外壳');
  const next=runtime.getConversationState().activeConversationId;
  expect(next).not.toBe(previous.id);
  expect(localStorage.getItem(key)).toBe(binding);
  expect(prepareCanvasRhinoTurn.mock.calls[0]).toEqual(expect.arrayContaining([next]));
  expect(JSON.stringify(h.requests[1].messages)).not.toContain('LIVE_OBJECT_FIXTURE');
  expect(getSelectedChatSkill(next)?.id).toBe(skillId);
  if (skillId === RHINO_DESIGN_SOP_SKILL_ID) {
   expect(JSON.stringify(h.requests[1].messages)).toContain('在俯视图核对宽深比');
   expect(JSON.stringify(h.requests[1].messages)).not.toContain('本轮用户选用的智能体：Rhino 产品建模与验收');
  }
  expect(getSelectedChatSkill((await runtime.newConversation()).id)).toBeUndefined();
 });
 it('forks a persistent draft before storing the new user message and excludes its old history from the model request',async()=>{
  const fork=vi.fn((id:string,text:string)=>liveBridge.shouldForkRhinoTarget(id,'target-canvas',text));
  const runtime=setup(undefined,{shouldForkRhinoTarget:fork,getActiveCanvasId:()=> 'target-canvas'});
  const previous=await runtime.newConversation('独立草稿');
  h.replies.push({content:'旧草稿记录已保留',toolCalls:[]});await runtime.sendMessage('OLD_DRAFT_OBJECT_FIXTURE');
  const key='rhino-headless-workspace:'+previous.id+':target-canvas',workspace='6dfe5f8e-cf15-4616-b59a-1ae1e8200520';
  localStorage.setItem(key,workspace);fork.mockClear();
  h.replies.push({content:'当前文档的新请求',toolCalls:[]});
  await runtime.sendMessage('在当前 Rhino 文档建模一个外壳');
  const state=runtime.getConversationState(),next=state.activeConversationId;
  expect(next).not.toBe(previous.id);expect(state.conversations.some(item=>item.id===previous.id)).toBe(true);
  expect(fork).toHaveBeenCalledWith(previous.id,'在当前 Rhino 文档建模一个外壳');
  expect(state.conversations.find(item=>item.id===next)?.model).toBe('fixture');
  expect(localStorage.getItem(key)).toBe(workspace);
  expect([...h.messages.values()].find(message=>message.content==='OLD_DRAFT_OBJECT_FIXTURE')?.conversationId).toBe(previous.id);
  expect([...h.messages.values()].find(message=>message.content==='在当前 Rhino 文档建模一个外壳')?.conversationId).toBe(next);
  expect(h.requests).toHaveLength(2);expect(JSON.stringify(h.requests[1].messages)).not.toContain('OLD_DRAFT_OBJECT_FIXTURE');
 });
 it('only retries an unconfirmed Rhino launch in a new independent draft after explicit confirmation', async () => {
  const failure = 'RHINO_OUTCOME_UNKNOWN: Rhino 已返回启动回执，但未能确认新实例和空白文档的身份。本轮未派发建模，当前对话不会重复启动。请手动打开 Rhino。';
  const prepareCanvasRhinoTurn = vi.fn(async () => ({ context: '{}', documentName: '新草稿', release: vi.fn() }))
    .mockRejectedValueOnce(new Error(failure));
  const runtime = setup(undefined, { productProfile: 'chat', conversationScope: 'desktop', prepareCanvasRhinoTurn });
  const prompt = '请用 Rhino 9 在独立草稿里按参考图建模一个盒子';
  await runtime.sendMessage(prompt, [{ id: 'ref', type: 'image', path: 'original.png' }]);
  const failed = last();
  expect(failed).toMatchObject({ status: 'error', content: expect.stringContaining(failure), toolCalls: [] });
  const confirm = vi.fn(async () => false);
  expect(await runtime.retryLast(failed.id, confirm)).toBe(false);
  expect(confirm).toHaveBeenCalledExactlyOnceWith('rhino-new-draft');
  expect(prepareCanvasRhinoTurn).toHaveBeenCalledTimes(1);
  expect(runtime.getConversationState().conversations).toHaveLength(1);
  expect(h.requests).toHaveLength(0);

  confirm.mockResolvedValueOnce(true);
  h.replies.push({ content: '尚未建模。', toolCalls: [] });
  const retry = runtime.retryLast(failed.id, confirm);
  expect(await runtime.retryLast(failed.id, confirm)).toBe(false);
  expect(await retry).toBe(true);
  const { activeConversationId, conversations } = runtime.getConversationState();
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(activeConversationId).not.toBe(failed.conversationId);
  expect(conversations).toHaveLength(2);
  expect(prepareCanvasRhinoTurn.mock.calls).toEqual([
    [failed.conversationId, prompt, undefined], [activeConversationId, prompt, undefined],
  ]);
  expect(h.messages.get(failed.id)).toEqual(failed);
  const users = [...h.messages.values()].filter(message => message.role === 'user');
  expect(users).toHaveLength(2);
  expect(users[1]).toMatchObject({ conversationId: activeConversationId, content: prompt,
    attachments: [{ path: 'original.png', messageId: users[1].id }] });
  expect(users[1].attachments[0].id).not.toBe(users[0].attachments[0].id);
  expect(h.requests).toHaveLength(1);
  expect(JSON.stringify(h.requests[0].messages)).toContain('reference-fixture');
  expect(executed).not.toHaveBeenCalled();
 });
 it('keeps a historical regenerate in its admitted conversation without calling the fresh-send fork hook',async()=>{
  const fork=vi.fn(()=>false),runtime=setup(undefined,{shouldForkRhinoTarget:fork});
  const previous=await runtime.newConversation('历史对话');
  h.replies.push({content:'第一轮回答',toolCalls:[]});await runtime.sendMessage('你好');
  const reply=last();fork.mockClear();fork.mockReturnValue(true);
  h.replies.push({content:'重新生成回答',toolCalls:[]});await runtime.retryLast(reply.id,async()=>true);
  expect(fork).not.toHaveBeenCalled();expect(runtime.getConversationState().activeConversationId).toBe(previous.id);
  expect(last().conversationId).toBe(previous.id);expect(h.requests).toHaveLength(2);
 });
 it('admits only one fresh send while the target conversation fork is being persisted',async()=>{
  const runtime=setup(undefined,{shouldForkRhinoTarget:()=>true}),previous=await runtime.newConversation('原草稿');
  const original=h.invoke.getMockImplementation()!;let release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  h.invoke.mockImplementation((command,args)=>command==='chat_upsert_conversation'&&args.conversation.id!==previous.id
    ?pending.then(()=>args.conversation):original(command,args));
  h.replies.push({content:'新目标回答',toolCalls:[]});const first=runtime.sendMessage('在当前 Rhino 文档建模');
  await Promise.resolve();
  expect(await runtime.sendMessage('在当前 Rhino 文档建模')).toBe(false);
  release();await first;
  expect(h.requests).toHaveLength(1);expect(runtime.getConversationState().conversations).toHaveLength(2);
 });
 it('leaves panel-origin requests in the panel-selected conversation',async()=>{
  const fork=vi.fn(()=>true),runtime=setup(undefined,{shouldForkRhinoTarget:fork});
  const previous=await runtime.newConversation('面板对话');
  h.replies.push({content:'你好',toolCalls:[]});await runtime.sendMessage('你好',[],undefined,undefined,undefined,'rhino',previous.id);
  expect(fork).not.toHaveBeenCalled();expect(runtime.getConversationState().activeConversationId).toBe(previous.id);
  expect(last().conversationId).toBe(previous.id);
 });
});

describe('delivery from a bound live document', () => {
 const bind = () => vi.spyOn(liveBridge, 'liveRhinoDeliveryTarget').mockReturnValue({instanceId:'fixture-instance',documentId:12});
 const nativeCopy = () => {
   const other = h.invoke.getMockImplementation()!;
   h.invoke.mockImplementation((command, args) => command === 'rhino_export_live_document'
     ? {documentId:12,readback:{verified:true,objectCount:1},files:[{format:'3dm',path:'D:/results/body.3dm',name:'Rhino 模型.3dm'}]}
     : other(command,args));
 };
 it('delivers the requested existing model through a single local copy with zero modeling or cloud calls', async () => {
   bind(); nativeCopy();
   await setup().sendMessage('给我模型文件',[],undefined,undefined,undefined,'rhino');
   expect(h.requests).toHaveLength(0);
   expect(executed).not.toHaveBeenCalled();
   expect(last().status).toBe('completed');
   expect(last().toolCalls.map(c=>c.toolName)).toEqual(['rhino_live_document_export']);
 });
 it('rejects a file-only request without a write grant before model dispatch', async () => {
   bind();
   vi.spyOn(workspacePermission, 'resolveWorkspacePermission').mockResolvedValue('read_only');
   await setup().sendMessage('给我模型文件',[],undefined,undefined,undefined,'rhino');
   expect(h.requests).toHaveLength(0);
   expect(executed).not.toHaveBeenCalled();
   expect(h.invoke.mock.calls.some(([cmd])=>cmd==='rhino_export_live_document')).toBe(false);
   expect(last().status).toBe('error');
 });
 it('keeps a bound work-in-progress when a subsequent refinement has no confirmed new commit', async () => {
   bind(); nativeCopy();
   const runtime = setup();
   executed.mockResolvedValueOnce({...writeReceipt,instanceId:'fixture-instance'});
   h.replies.push(call('build',{script:'doc.Objects.AddBrep(part)'},'rhino_native_run_python'),{content:'完成。',toolCalls:[]});
   await runtime.sendMessage('帮我建模一个盒子',[],undefined,undefined,undefined,'rhino');
   const first = last();
   expect(first.toolCalls.some(c=>c.toolName==='rhino_live_document_export')).toBe(true);
   h.replies.push(new Error('Rhino refinement interrupted'));
   await runtime.sendMessage('继续完善',[],undefined,undefined,undefined,'rhino',first.conversationId);
   const second = last();
   expect(second.id).not.toBe(first.id);
   expect(second.content).toContain('本轮修改尚未确认');
   expect(second.toolCalls.some(c=>c.toolName==='rhino_live_document_export' && JSON.parse(c.resultJson!).draft)).toBe(true);
 });
 it('automatically attaches the verified copy after normal modeling without an explicit file request', async () => {
   bind(); nativeCopy();
   executed.mockResolvedValueOnce({...writeReceipt, instanceId:'fixture-instance'});
   h.replies.push(call('build',{script:'doc.Objects.AddBrep(part)'},'rhino_native_run_python'),{content:'完成。',toolCalls:[]});
   await setup().sendMessage('按图建模',[{id:'reference',type:'image',path:'fixture.png'}],undefined,undefined,undefined,'rhino');
   expect(last().toolCalls.filter(c=>c.toolName==='rhino_live_document_export'), JSON.stringify({text:last().content,calls:last().toolCalls.map(c=>[c.toolName,c.status,c.resultJson?.slice(0,550)])})).toHaveLength(1);
 });
});

describe('DSH Rhino receipt handoff in the Chat runtime', () => {
 it.each([
  ['独立草稿建模', true, true, true],
  ['在当前文档建模', false, true, true],
  ['建模，不要导出', true, true, false],
  ['建模', true, false, false],
 ] as const)('exports a verified official MCP workpiece once after %s (owned=%s, verified=%s)', async (prompt,owned,verified,deliver)=>{
  const exportModel=vi.fn(async()=>({readback:{verified:true,objectCount:1},files:[{format:'3dm',path:'D:/results/official.3dm',name:'Rhino-model.3dm'}]}));
  const runtime=setup(undefined,{conversationScope:'desktop',
    prepareCanvasRhinoTurn:async()=>({context:'{}',documentName:'MCP',exportModel,release:vi.fn()})});
  const target = { transport: 'official-mcp', slotId: 's', pid: 123, port: 10501, documentId: 12,
    processToken: '638000000000000000', owned, version: '9' };
  const operationId = 'native-build';
  executed.mockResolvedValueOnce({...writeReceipt,officialMcp:true,officialTarget:target,operationId,
    checkpoint:{target,operationId:operationId + ':checkpoint',outcome:'completed',readback:{verified,objectCount:1}}});
  const content = deliver ? '主体按 1.8 mm 壁厚建模。附件已导出 [盒子](D:/guessed.3dm)。间隙需要实测。' : '完成。';
  h.replies.push(call('build',{script:'__rhino_doc__.Objects.AddBrep(part)'},'rhino_native_run_python'),{content,toolCalls:[]});
  await runtime.sendMessage('用 Rhino '+prompt+'一个盒子');
  expect(executed).toHaveBeenCalledTimes(1);
  expect(last().status,last().content).toBe('completed');
  expect(exportModel).toHaveBeenCalledTimes(deliver?1:0);
  expect(last().toolCalls.filter(c=>c.toolName==='rhino_headless_export')).toHaveLength(deliver?1:0);
  if(deliver) {
    expect(last().content).toContain('D:/results/official.3dm');
    expect(last().content).toContain('1.8 mm');
    expect(last().content).toContain('间隙需要实测');
    expect(last().content).not.toContain('guessed.3dm');
  }
 });
 it('can clarify a variant before modeling, then use the answer in the same Rhino task', async () => {
  const questions = [{ id: 'variant', question: '需要哪个机型的保护壳？', options: [{label:'标准版'}, {label:'加大版'}] }];
  const panel = vi.spyOn(ChatInteractions.prototype, 'open').mockImplementation(async (_scope,owner,_args,finish) => {
   finish({ status:'completed', answers:[{ id:'variant', selected:['加大版'] }], continueTurn:true }, {...owner,questions,expiresAt:Date.now()+60_000});
  });
  executed.mockResolvedValueOnce(writeReceipt);
  h.replies.push(call('clarify',{questions},'ask_user_question'),
    call('build',{script:'doc.Objects.AddBrep(part)'},'rhino_native_run_python'),{content:'完成。', toolCalls:[]});
  await setup().sendMessage('调用 Rhino 9 建模一个手机壳',[],undefined,undefined,undefined,'rhino');
  expect(h.requests[0].tools.map((t:any) => t.function.name)).toContain('ask_user_question');
  expect(panel).toHaveBeenCalledTimes(1);
  expect(h.requests[1].messages).toContainEqual(expect.objectContaining({role:'tool',tool_call_id:'clarify',content:expect.stringContaining('加大版')}));
  expect(executed.mock.calls.map(([name])=>name)).toEqual(['rhino_native_run_python']);
  expect(last().status).toBe('completed');
 });
 it('preserves a genuine text clarification after research without recording a model or asking for a write', async () => {
  const content = '需要哪一款机型？不同型号的开孔不一样。';
  h.replies.push(call('lookup',{query:'case dimensions'},'web_search'), {content,toolCalls:[]});
  await setup().sendMessage('调用 Rhino 9 建模一个手机壳',[],undefined,undefined,undefined,'rhino');
  expect(last()).toMatchObject({content, status:'completed'});
  expect(executed.mock.calls.map(([name])=>name)).toEqual(['web_search']);
  expect(h.requests).toHaveLength(2);
 });
 it('does not accept an unverified model claim with a question appended', async () => {
  h.replies.push({content:'已完成建模。还需要调整吗？',toolCalls:[]});
  await setup().sendMessage('调用 Rhino 9 建模一个手机壳',[],undefined,undefined,undefined,'rhino');
  expect(last().status).toBe('error');
 });
 it('continues a modeling request once when the model finishes before calling Rhino', async () => {
  executed.mockResolvedValueOnce(writeReceipt);
  h.replies.push({ content:'马上建模。', toolCalls:[] },call('build',{script:'doc.Objects.AddBrep(part)'},'rhino_native_run_python'),{content:'完成。', toolCalls:[]});
  await setup().sendMessage('帮我生成一颗M6的内六角沉头螺钉',[],undefined,undefined,undefined,'rhino');
  expect(executed).toHaveBeenCalledTimes(1);
  expect(last().status).toBe('completed');
 });
 it('retains an uncertain write, permits inspection and refuses a materially changed script in the same task', async () => {
  const python = 'rhino_native_run_python';
  executed.mockRejectedValueOnce(Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: lost response after dispatch'));
  h.replies.push(call('first',{script:'build()'},python), call('inspect',{},'rhino_get_context'),
    call('again',{script:'build_differently()'},python), {content:'The new model is finished.',toolCalls:[]});
  await setup().sendMessage('Create the geometry with Python.',[],undefined,undefined,undefined,'rhino');
  expect(executed.mock.calls.map(([name])=>name)).toEqual([python,'rhino_get_context']);
  expect(last().toolCalls.map(c=>c.status)).toEqual(['error','completed','error']);
  expect(last().toolCalls[2].resultJson).toContain('"dispatched":false');
  expect(h.requests[3].messages).toContainEqual(expect.objectContaining({role:'tool',tool_call_id:'again',content:expect.stringContaining('"dispatched":false')}));
  expect(last()).toMatchObject({status:'error',content:expect.stringContaining('无法确认')});
 });
 it('accepts a verified geometry change and withholds the same completion claim when reference review is outstanding', async () => {
  for (const withReference of [false,true]) {
    executed.mockResolvedValueOnce(writeReceipt);
    h.replies.push(call('build',{script:'doc.Objects.AddBrep(part)'},'rhino_native_run_python'),{content:'Delivered.',toolCalls:[]});
    await setup().sendMessage('Create the geometry with Python.',withReference?[{id:'ref',type:'image',path:'fixture.png'}]:[],undefined,undefined,undefined,'rhino');
    expect(last()).toMatchObject(withReference?{status:'error',content:expect.stringContaining('外观验收')}:{status:'completed',content:'Delivered.'});
    if (withReference) {
      const currentId = last().id;
      const published = h.invoke.mock.calls.filter(([cmd,args]) => cmd === 'chat_upsert_message' && args.message.id === currentId);
      expect(published.some(([,args]) => args.message.content === 'Delivered.')).toBe(false);
    }
  }
  expect(executed).toHaveBeenCalledTimes(2);
 });
});

it('rejects mid-provider steering and does not dispatch a late model receipt after manual stop', async () => {
  let reply!: (value: DshTestModelResult) => void;
  h.replies.push(new Promise(resolve => { reply = resolve; }));
  const runtime = setup(), task = runtime.sendMessage('帮我建模', [], undefined, undefined, undefined, 'rhino');
  await vi.waitFor(() => expect(h.requests).toHaveLength(1));
  expect(await runtime.appendToActiveTurn('按钮再内缩 1 毫米')).toBe(false);
  await runtime.stop();
  reply(call('stale',{script:'old()'},'rhino_native_run_python'));
  await task;
  expect(executed).not.toHaveBeenCalled();
  expect(last().status).toBe('cancelled');
  expect(h.requests).toHaveLength(1);
});

it('keeps the settled sibling receipt and stops without dispatching the rest of the batch', async () => {
  const runtime = setup();
  h.replies.push({content:'',toolCalls:[
    ...call('first',{},'rhino_get_context').toolCalls,...call('wait',{},'rhino_list_objects').toolCalls,
    ...call('stale',{script:'old()'},'rhino_native_run_python').toolCalls,
  ]});
  let started!: () => void, release!: () => void;
  const running = new Promise<void>(resolve => {started=resolve;});
  executed.mockResolvedValueOnce({source:'rhino',content:'verified current state'}).mockImplementationOnce(async()=>{
    started(); await new Promise<void>(resolve => {release=resolve;}); return {source:'rhino',content:'objects'};
  });
  const task=runtime.sendMessage('帮我建模',[],undefined,undefined,undefined,'rhino');
  await running;
  expect(await runtime.appendToActiveTurn('保留已有外壳')).toBe(false);
  await runtime.stop();
  release(); await task;
  expect(executed.mock.calls.map(([n])=>n)).toEqual(['rhino_get_context','rhino_list_objects']);
  expect(last().toolCalls[0]).toMatchObject({status:'completed',resultJson:expect.stringContaining('verified current state')});
  expect(last().status).toBe('cancelled');
});

it('publishes a downloadable 3DM after a committed background modeling step', async () => {
  const name = 'rhino_native_headless_build';
  const exportModel = vi.fn(async () => ({ readback: { verified: true }, files: [{ id: 'model', name: '模型.3dm', format: '3dm', path: 'C:/generated/model.3dm', previewPath: 'C:/generated/model.png' }] }));
  const release = vi.fn();
  const tool: RhinoNativeTool = {
    name, description: 'Build a solid', readOnly: false, destructive: false, workflowPhase: 'build',
    inputSchema: { type: 'object', properties: { operation: { type: 'string' } }, required: ['operation'] },
  };
  const runtime = setup(undefined, {
    prepareCanvasRhinoTurn: async () => ({ context: '{"objects":[]}', documentName: '后台 Rhino', exportModel, release }),
    additionalTools: (id, source) => {
      if (source !== 'rhino') return [];
      registerRhinoNativeTools(id, [tool]);
      return [{ type: 'function', function: { name, description: tool.description, parameters: tool.inputSchema } }];
    },
  });
  executed.mockResolvedValueOnce({source:'rhino',content:'Committed',committed:true,operation:'box',objects:[nativePart('body',bodyPart.id,'Brep')]});
  h.replies.push(call('box', { operation: 'box' }, name), { content: '建模完成。', toolCalls: [] });
  expect(await runtime.sendMessage('帮我建模')).toBe(true);
  expect(exportModel).toHaveBeenCalledTimes(1);
  expect(last().toolCalls).toContainEqual(expect.objectContaining({ toolName: 'rhino_headless_export', status: 'completed', resultJson: expect.stringContaining('model.3dm') }));
  expect(release).toHaveBeenCalledTimes(1);
});

it.each(['rejected', 'both parts present', 'replaced'])('requires a real replacement after rejecting removal of the delivery (%s)', async outcome => {
  const name = RHINO_HEADLESS_BUILD_TOOL;
  const build: RhinoNativeTool = { name, description: 'Build parts', readOnly: false, destructive: false, workflowPhase: 'build',
    inputSchema: { type: 'object', properties: { operation: { type: 'string' }, ids: { type: 'array', items: { type: 'string' } } } } };
  const exportModel = vi.fn(async () => ({ readback: { verified: true }, files: [{ format: '3dm', path: 'C:/fixture/replacement.3dm' }] }));
  const runtime = setup(undefined, { additionalTools: id => {
    registerRhinoNativeTools(id, [build]);
    return [{ type: 'function', function: { name, description: build.description, parameters: build.inputSchema } }];
  } });
  const old = nativePart('old', bodyPart.id, 'Brep'), fresh = nativePart('replacement', wingPart.id, 'Brep');
  const removal = { operation: 'remove', ids: [old.id] };
  executed.mockResolvedValueOnce({ committed: true, operation: 'box', objects: [old] })
    .mockRejectedValueOnce(new RhinoHeadlessGeometryError('WOULD_EMPTY_WORKSPACE: 删除未执行，请先创建替换件。'));
  h.replies.push(call('old', { operation: 'box' }, name), call('wipe', removal, name));
  if (outcome !== 'rejected') {
    executed.mockResolvedValueOnce({ committed: true, operation: 'sphere', objects: [old, fresh] });
    h.replies.push(call('new', { operation: 'sphere' }, name));
  }
  if (outcome === 'replaced') {
    executed.mockResolvedValueOnce({ committed: true, operation: 'remove', objects: [fresh] });
    h.replies.push(call('cleanup', removal, name));
  }
  h.replies.push({ content: '已完成替换。', toolCalls: [] });
  await runtime.sendMessage('帮我建模并替换旧部件', [], undefined, undefined, undefined, 'rhino', undefined, undefined,
    async () => ({ context: '{}', documentName: 'test', exportModel, release: vi.fn() }));
  expect(last().status).toBe(outcome === 'replaced' ? 'completed' : 'error');
  expect(last().toolCalls.find(c => c.status === 'error')?.resultJson).toContain('would_empty_workspace');
  expect(exportModel).toHaveBeenCalledExactlyOnceWith(outcome === 'replaced' ? undefined : 'draft');
});

it.each([
  ['清空后台草稿，删除唯一的物体', true],
  ['先删除唯一的物体，再创建替换件', false],
] as const)('handles an empty committed inventory for %s', async (request, allowEmptyResult) => {
  const name = RHINO_HEADLESS_BUILD_TOOL, exportModel = vi.fn();
  const build: RhinoNativeTool = { name, description: 'Remove parts', readOnly: false, destructive: false, workflowPhase: 'build',
    inputSchema: { type: 'object', properties: { operation: { type: 'string' }, ids: { type: 'array', items: { type: 'string' } } } } };
  const runtime = setup(undefined, { additionalTools: id => {
    registerRhinoNativeTools(id, [build]);
    return [{ type: 'function', function: { name, description: build.description, parameters: build.inputSchema } }];
  } });
  executed.mockResolvedValueOnce({ committed: true, operation: 'remove', objects: [] });
  h.replies.push(call('clear', { operation: 'remove', ids: [bodyPart.id] }, name), { content: '完成。', toolCalls: [] });
  await runtime.sendMessage(request, [], undefined, undefined, undefined, 'rhino', undefined, undefined,
    async () => ({ context: '{}', documentName: 'test', allowEmptyResult, exportModel, release: vi.fn() }));
  expect(last().status).toBe(allowEmptyResult ? 'completed' : 'error');
  expect(exportModel).not.toHaveBeenCalled();
});

it('repairs only the failed background part and does not resend the same rejected cage', async () => {
  const name = RHINO_HEADLESS_BUILD_TOOL;
  const exportModel = vi.fn(async () => ({ readback: { verified: true }, files: [{ id: 'model', name: '模型.3dm', format: '3dm', path: 'C:/generated/model.3dm' }] }));
  const build = vi.fn<ChatToolExecutor>();
  const tool: RhinoNativeTool = {
    name, description: 'Build SubD', readOnly: false, destructive: false, workflowPhase: 'build',
    inputSchema: { type: 'object', properties: { operation: { type: 'string' }, name: { type: 'string' }, cageVertices: { type: 'array' } } },
  };
  const runtime = setup(undefined, {
    executeTool: build,
    prepareCanvasRhinoTurn: async () => ({ context: '{"objects":[]}', documentName: '后台 Rhino', exportModel, release: vi.fn() }),
    additionalTools: (id, source) => {
      if (source !== 'rhino') return [];
      registerRhinoNativeTools(id, [tool]);
      return [{ type: 'function', function: { name, description: tool.description, parameters: tool.inputSchema } }];
    },
  });
  const body = { operation: 'subd', name: 'body' };
  const bad = { operation: 'subd', name: 'wing', cageVertices: [[0, 0, 0]] };
  const corrected = { ...bad, cageVertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]] };
  build.mockResolvedValueOnce({ committed: true, operation:'subd', objects:[bodyPart] })
    .mockRejectedValueOnce(new RhinoHeadlessGeometryError('Unused cageVertices indices: 0.'))
    .mockResolvedValueOnce({ committed: true, operation:'subd', objects:[bodyPart,wingPart] });
  h.replies.push(call('body', body, name), call('bad', bad, name), call('duplicate', bad, name), call('fixed', corrected, name),
    { content: '已补完小翼。', toolCalls: [] });
  expect(await runtime.sendMessage('用 SubD 建模')).toBe(true);
  expect(build.mock.calls.map(entry => entry[1])).toEqual([body, bad, corrected]);
  expect(last().toolCalls[2]).toMatchObject({ toolName: name, argumentsJson: JSON.stringify(bad), status: 'error', resultJson: expect.stringContaining('"dispatched":false') });
  expect(h.requests[3].messages).toContainEqual(expect.objectContaining({role: 'tool', tool_call_id: 'duplicate', content: expect.stringContaining('"dispatched":false')}));
  expect(JSON.stringify(h.requests[2].messages)).toContain('Unused cageVertices indices: 0.');
  expect(exportModel).toHaveBeenCalled();
  expect(last().status).toBe('completed');
});

it.each([
  ['canvas', '按参考图建模'],
  ['desktop', '帮我调用rhino9建模这个'],
  ['desktop', '帮我调用rhin9建模一颗M6的内六角沉头螺钉'],
] as const)('routes a %s Chat request through Rhino, passing actual image pixels and the verified scene context', async (conversationScope, content) => {
  const release = vi.fn();
  const prepareCanvasRhinoTurn = vi.fn(async () => ({
    context: '{"documentId":28,"units":"Millimeters"}', documentName: 'Fixture Rhino', release,
  }));
  const runtime = setup(undefined, { prepareCanvasRhinoTurn, conversationScope });
  h.replies.push(call('ctx', {}, 'rhino_get_context'), { content: '已读取当前文档。', toolCalls: [] });
  expect(await runtime.sendMessage(content, [{ id: 'source', type: 'image', path: 'fixture.png' }])).toBe(true);
  expect(prepareCanvasRhinoTurn).toHaveBeenCalledTimes(1);
  expect(executed).toHaveBeenCalledWith('rhino_get_context', {}, expect.objectContaining({ executionSource: 'rhino' }));
  expect(h.requests[0].tools.map((tool: any) => tool.function.name)).toContain(RHINO_MODELING_SKILL_RESOURCE_TOOL);
  const messages = h.requests[0].messages;
  expect(messages).toContainEqual({ role: 'user', content: '{"documentId":28,"units":"Millimeters"}' });
  expect(messages.at(-1).content).toContainEqual(expect.objectContaining({ type: 'image_url' }));
  expect([...h.messages.values()].find(message => message.role === 'user')?.content).toBe(content);
  expect(release).toHaveBeenCalledTimes(1);
});

it('reports a missing Rhino connection in the Chat transcript without falling back to a model request', async () => {
  const prepareCanvasRhinoTurn = vi.fn(async () => { throw new Error('请打开 Rhino 文档'); });
  const runtime = setup(undefined, { prepareCanvasRhinoTurn });
  expect(await runtime.sendMessage('帮我建模')).toBe(true);
  expect(last()).toMatchObject({ status: 'error', content: expect.stringContaining('请打开 Rhino 文档') });
  expect(h.requests).toHaveLength(0);
  h.replies.push({ content: '这里是建模步骤。', toolCalls: [] });
  expect(await runtime.sendMessage('怎么用 Rhino 建模？')).toBe(true);
  expect(prepareCanvasRhinoTurn).toHaveBeenCalledTimes(1);
});

it('retains the Rhino route across consecutive short retries after a failed SubD attempt', async () => {
  const prepareCanvasRhinoTurn = vi.fn(async () => { throw new Error('Rhino test connection unavailable'); });
  const runtime = setup(undefined, { prepareCanvasRhinoTurn });
  const original = '帮我在 Rhino 9 用细分建模这个';
  for (const message of [original, '再试试', '重试一下。']) {
    expect(await runtime.sendMessage(message)).toBe(true);
    expect(last()).toMatchObject({ status: 'error', content: expect.stringContaining('Rhino test connection unavailable') });
  }
  expect(prepareCanvasRhinoTurn).toHaveBeenCalledTimes(3);
  expect(prepareCanvasRhinoTurn.mock.calls).toEqual([
    [expect.any(String), original, undefined],
    [expect.any(String), '再试试', { requestedMajor: 9, useExistingWorkspace: true }],
    [expect.any(String), '重试一下。', { requestedMajor: 9, useExistingWorkspace: true }],
  ]);
  expect(h.requests).toHaveLength(0);
  h.replies.push({ content: '换个话题。', toolCalls: [] }, { content: '普通对话。', toolCalls: [] });
  expect(await runtime.sendMessage('讲一个故事')).toBe(true);
  expect(await runtime.sendMessage('再试试')).toBe(true);
  expect(prepareCanvasRhinoTurn).toHaveBeenCalledTimes(3);
});

it('explains an unconfirmed Rhino draft save with the model after inspection and resumes the same draft on 继续', async () => {
  const prepareCanvasRhinoTurn = vi.fn(async () => ({ context: '{}', documentName: '独立草稿', release: vi.fn() }));
  const runtime = setup(undefined, { productProfile: 'chat', conversationScope: 'desktop', prepareCanvasRhinoTurn });
  const failure = 'RHINO_NATIVE_OUTCOME_UNCONFIRMED: Rhino 保存文件大小无效';
  executed.mockRejectedValueOnce(new Error(failure)).mockResolvedValueOnce(unchangedReceipt);
  h.replies.push(call('build', { script: 'build()' }, 'rhino_native_run_python'),
    call('inspect', {}, 'rhino_get_context'), { content: '写入结果尚未确认。', toolCalls: [] });
  expect(await runtime.sendMessage('请用 Rhino 9 在独立草稿里建模一个盒子')).toBe(true);
  expect(last().toolCalls).toEqual([
    expect.objectContaining({ toolName: 'rhino_native_run_python', status: 'error', resultJson: expect.stringContaining(failure) }),
    expect.objectContaining({ toolName: 'rhino_get_context', status: 'completed' }),
  ]);
  expect(last().content).toContain('3DM 草稿');
  const { conversationId, id } = last();
  const requestCount = h.requests.length;
  h.invoke.mockClear();
  executed.mockClear();
  prepareCanvasRhinoTurn.mockClear();

  h.intent='review';
  h.replies.push({ content:'模型已核对未确认的 3DM 草稿记录。', toolCalls:[] });
  expect(await runtime.sendMessage('啊？')).toBe(true);
  h.intent='resume';
  expect.soft(last().id).not.toBe(id);
  expect.soft(last()).toMatchObject({ conversationId, status: 'completed', content: expect.stringContaining('3DM'), toolCalls: [] });
  expect.soft(h.requests).toHaveLength(requestCount+1);
  expect(h.requests[h.requests.length - 1]?.tools.map((t: any) => t.function.name)).toContain('search_tools');
  expect(JSON.stringify(h.requests[h.requests.length-1]?.messages)).toContain('3DM');
  // Intent review uses a tool-free model request. No modeling tools may be sent.
  expect.soft(executed).not.toHaveBeenCalled();
  expect.soft(prepareCanvasRhinoTurn).not.toHaveBeenCalled();

  h.replies.push({ content: '需要确认草稿中的几何体。', toolCalls: [] });
  expect(await runtime.sendMessage('继续')).toBe(true);
  // Pending deliveries reconnect using the original request, not the interjection.
  expect(prepareCanvasRhinoTurn).toHaveBeenCalledExactlyOnceWith(conversationId, '请用 Rhino 9 在独立草稿里建模一个盒子', { requestedMajor: 9, useExistingWorkspace: true });
});

it('keeps a fresh chat and ordinary desktop URL attachments out of the previous Rhino route', async () => {
  const prepareCanvasRhinoTurn = vi.fn(async () => { throw new Error('Fixture: original attempt interrupted'); });
  const prepareImage = vi.fn(async () => { throw Error('Unexpected desktop URL preparation'); });
  const createVisionAttachmentResolver = vi.fn((options?: { prepareRemoteReferences?: boolean }) =>
    createChatVisionAttachmentResolver({ ...options, invokeCommand: prepareImage }));
  const runtime = setup(undefined, { prepareCanvasRhinoTurn, createVisionAttachmentResolver, conversationScope: 'desktop' });
  await runtime.sendMessage('在 Rhino 9 里建一个外壳模型');
  await runtime.newConversation();
  const remote = 'https://example.test/desktop-reference.png';
  h.replies.push({ content: '普通桌面回复。', toolCalls: [] });
  await runtime.sendMessage('继续建模', [{ id: 'ordinary', type: 'image', path: remote }]);
  expect(prepareCanvasRhinoTurn).toHaveBeenCalledTimes(1);
  expect(createVisionAttachmentResolver).toHaveBeenCalledExactlyOnceWith({ prepareRemoteReferences: false });
  expect(prepareImage).not.toHaveBeenCalled();
  expect(h.requests[0].messages[h.requests[0].messages.length - 1].content).toContainEqual(expect.objectContaining({
    type: 'image_url', image_url: expect.objectContaining({ url: remote }),
  }));
});

it('uses the current document and new reference instead of the historical Rhino 9 route and picture', async () => {
  const prepareCanvasRhinoTurn = vi.fn()
    .mockRejectedValueOnce(new Error('Fixture: original attempt interrupted'))
    .mockResolvedValueOnce({ context: '{"documentId":28}', documentName: 'Current document', release: vi.fn() });
  const resolveReference = vi.fn(async (attachment: { id: string }) => `reference-images/${attachment.id}.png`);
  const runtime = setup(resolveReference, { prepareCanvasRhinoTurn, conversationScope: 'desktop' });
  await runtime.sendMessage('在 Rhino 9 里建一个外壳模型', [{ id: 'original-photo', type: 'image', path: 'old.png' }]);
  const conversationId = last().conversationId;
  h.replies.push(call('ctx', {}, 'rhino_get_context'), { content: '已读取当前工作件。', toolCalls: [] });
  const request = '使用当前打开的 Rhino 文件，按新参考图复评模型';
  await runtime.sendMessage(request, [{ id: 'selected-photo', type: 'image', path: 'new.png' }]);
  expect(prepareCanvasRhinoTurn).toHaveBeenLastCalledWith(conversationId, request, { requestedMajor: undefined, useExistingWorkspace: false });
  expect(resolveReference.mock.calls.map(([image]) => image.id)).toEqual(['selected-photo']);
});

it('reports missing canvas references before starting reference-based Rhino modeling', async () => {
  expect(await setup().sendMessage('按画布里的三视图重新建模', [], undefined, undefined, undefined, 'rhino')).toBe(true);
  expect(h.requests).toHaveLength(0);
  expect(executed).not.toHaveBeenCalled();
  expect(last().status).toBe('error');
  expect(last().content).toContain('本轮没有收到建模参考图');
});

it('does not start Rhino modeling with a partially failed reference set', async () => {
  const references = ['front', 'side'].map(id => ({ id, type: 'image' as const, path: `C:/fixture/${id}.jpg` }));
  await setup(async image => image.id === 'front' ? 'data:image/jpeg;base64,QUJD' : '')
    .sendMessage('根据三视图建模', references, undefined, undefined, undefined, 'rhino');
  expect(h.requests).toHaveLength(0);
  expect(executed).not.toHaveBeenCalled();
  expect(last().status).toBe('error');
  expect(last().content).toContain('有建模参考图未能读取或上传');
});

it('finishes 32 independent inspections across several DSH rounds', async () => {
  for (let i=0;i<8;i++) h.replies.push({content:'',toolCalls:Array.from({length:4},(_,j)=>
    call('graph-'+i+'-'+j,{},'rhino_native_g1_get_canvas_graph').toolCalls[0])});
  h.replies.push({content:'All requested inspections completed.',toolCalls:[]});
  await setup().sendMessage('Inspect the GH graph.',[],undefined,undefined,undefined,'rhino');
  expect(h.requests).toHaveLength(9);
  expect(executed).toHaveBeenCalledTimes(32);
  expect(last().toolCalls).toHaveLength(32);
  expect(last().status).toBe('completed');
});

it('honors manual stop after the 27th inspection within a batched turn', async () => {
  const runtime=setup();
  for (let i=0;i<8;i++) h.replies.push({content:'',toolCalls:Array.from({length:4},(_,j)=>
    call('graph-'+i+'-'+j,{},'rhino_native_g1_get_canvas_graph').toolCalls[0])});
  executed.mockImplementation(async()=>{
    if (executed.mock.calls.length===27) await runtime.stop();
    return {source:'rhino',content:'{"objects":[]}'};
  });
  await runtime.sendMessage('Inspect the current GH graph.',[],undefined,undefined,undefined,'rhino');
  expect(executed).toHaveBeenCalledTimes(27);
  expect(last().status).toBe('cancelled');
});

it('continues Rhino inspections past 16 rounds and 64 calls, then uses the verified final reply', async () => {
  for (let i=0;i<24;i++) h.replies.push({content:'',toolCalls:Array.from({length:3},(_,j)=>
    call('continued-graph-'+i+'-'+j,{},'rhino_native_g1_get_canvas_graph').toolCalls[0])});
  h.replies.push({content:'Verified Rhino graph.',toolCalls:[]});
  await setup().sendMessage('Inspect the GH graph.',[],undefined,undefined,undefined,'rhino');
  expect(executed).toHaveBeenCalledTimes(72);
  expect(h.requests).toHaveLength(25);
  await vi.waitFor(()=>expect(last()).toMatchObject({status:'completed',content:'Verified Rhino graph.'}));
});

it('publishes a newly saved conversation to the bridge before React runs state updater functions', async () => {
  const runtime = setup();
  h.deferStateUpdaters = true;
  const created = await runtime.newConversation('新对话');
  expect(created).toBeTruthy();
  expect(runtime.conversations).toEqual([]);
  expect(runtime.getConversationState().activeConversationId).toBe(created.id);
  expect(runtime.getConversationState().conversations.map(item => item.id)).toContain(created.id);
});
describe('read-only GH discovery repairs in the actual Chat runtime, no native writes or paid calls',()=>{
 it('repairs two independent searches separated by successful results without exhausting a stale budget',async()=>{
  h.replies.push(call('bad-one',{}),call('fixed-one',{query:'Populate Geometry',limit:8}),call('graph',{},'rhino_native_g1_get_canvas_graph'),call('bad-two',{query:['Sphere']}),call('fixed-two',{query:'Sphere'}),{content:'已完成组件资料查询，未执行建模。',toolCalls:[]});
  await setup().sendMessage('查询两个组件的端口资料，不要建模。',[],undefined,undefined,undefined,'rhino');
  expect(last().status).toBe('completed');
  expect(last().toolCalls.map(t=>t.status)).toEqual(['error','completed','completed','error','completed']);
  expect(executed).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(h.requests[0].messages)).toContain('search a short component concept');
  expect(JSON.stringify(h.requests[0].messages)).toContain('exact component GUIDs and port types');
  expect(executed.mock.calls.map(([name])=>name)).toEqual([search,'rhino_native_g1_get_canvas_graph',search]);
 });
 it('stops an unresolved repeated invalid query and exposes the actual missing field',async()=>{
  h.replies.push(call('bad-one',{}),call('bad-again',{}),{content:'All queries finished.',toolCalls:[]});
  await setup().sendMessage('查询组件的端口资料。',[],undefined,undefined,undefined,'rhino');
  expect(last().status).toBe('error');expect(executed).not.toHaveBeenCalled();expect(h.requests).toHaveLength(3);
  expect(last().content).toContain('具体原因');expect(last().content).toContain('query');
 });
});

describe('generic GH2 modeling acceptance in the actual Chat runtime',()=>{
 const component='a1111111-1111-4111-8111-111111111111';
 const output='b1111111-1111-4111-8111-111111111111';
 const plan={componentIds:[component],geometryOutputIds:[output]};
 const good={version:1,documentId:component,componentIds:[component],status:'passed',graphChanged:false,previewAvailable:true,issues:[],outputs:[{id:output,items:1,validGeometryItems:1,invalidGeometryItems:0,rawItemTypes:{'Rhino.Geometry.Brep':1}}]};
 it('uses DSH tool receipts for diagnosis, targeted conversion repair, solve and fresh verification',async()=>{
  h.replies.push(call('build',{},'rhino_native_g2_apply_graph'),
   call('diagnose',plan,GH2_VERIFY_MODEL_TOOL),
   call('repair',{...plan,expectedDocumentId:component},GH2_REPAIR_OUTPUTS_TOOL),
   call('solve',{},'rhino_native_g2_solve_canvas'),call('verify',plan,GH2_VERIFY_MODEL_TOOL),
   {content:'The actual native geometry and preview data passed verification.',toolCalls:[]});
  let verified=0;
  executed.mockImplementation(async(name:string)=>name===GH2_VERIFY_MODEL_TOOL
   ? {source:'rhino',content:'native receipt',gh2Verification:++verified===1?{...good,status:'needs_attention',previewAvailable:false,issues:[{code:'python_output_not_marshaled'}],outputs:[{...good.outputs[0],validGeometryItems:0,rawItemTypes:{'Python.Runtime.PyObject':1}}]}:good}
   : {source:'rhino',content:name===GH2_REPAIR_OUTPUTS_TOOL?'settings_changed; modelVerified=false':'ok'});
  await setup().sendMessage('Build an editable GH2 model with visible geometry.',[],undefined,undefined,undefined,'rhino');
  expect(last().status).toBe('completed');
  expect(executed.mock.calls.map(([name])=>name)).toEqual(['rhino_native_g2_apply_graph',GH2_VERIFY_MODEL_TOOL,GH2_REPAIR_OUTPUTS_TOOL,'rhino_native_g2_solve_canvas',GH2_VERIFY_MODEL_TOOL]);
  expect(h.requests[2].messages).toContainEqual(expect.objectContaining({role:'tool',tool_call_id:'diagnose',content:expect.stringContaining('python_output_not_marshaled')}));
  expect(h.requests).toHaveLength(6);
  expect(last().content).not.toContain('Done');
 });
 it('does not accept a console success or a setting change without an acceptance receipt',async()=>{
  h.replies.push(call('build',{},'rhino_native_g2_apply_graph'),{content:'Done',toolCalls:[]},{content:'I changed the setting; done.',toolCalls:[]});
  await setup().sendMessage('Build a GH2 model.',[],undefined,undefined,undefined,'rhino');
  expect(last().status).toBe('error');expect(last().content).toContain('尚未通过最终输出验收');
  expect(last().content).not.toContain('done.');
 });
 it('invalidates a passed audit when another write occurs afterwards',async()=>{
  h.replies.push(call('build',{},'rhino_native_g2_apply_graph'),call('first-audit',plan,GH2_VERIFY_MODEL_TOOL),
   call('later-write',{operations:[{op:'update',id:component}]},'rhino_native_g2_apply_graph'),{content:'Done',toolCalls:[]},{content:'Done anyway',toolCalls:[]});
  executed.mockImplementation(async(name:string)=>name===GH2_VERIFY_MODEL_TOOL?{source:'rhino',content:'receipt',gh2Verification:good}:{source:'rhino',content:'ok'});
  await setup().sendMessage('Build and revise a GH2 model.',[],undefined,undefined,undefined,'rhino');
  expect(last().status).toBe('error');expect(last().content).toContain('尚未通过最终输出验收');
 });
 it('does not gate read-only GH2 inspection on producing new geometry',async()=>{
  h.replies.push(call('read',{},'rhino_native_g2_get_canvas_graph'),{content:'The existing graph has no output.',toolCalls:[]});
  await setup().sendMessage('Inspect the existing GH2 graph only.',[],undefined,undefined,undefined,'rhino');
  expect(last().status).toBe('completed');expect(executed).toHaveBeenCalledOnce();
 });
});


describe('explicit GH component modeling preference in the actual Chat runtime',()=>{
 it('offers the editable GH graph tools and withholds script execution tools when the user asks for components',async()=>{
  h.replies.push({content:'I will build this from native Grasshopper components.',toolCalls:[]});
  await setup().sendMessage('Please build this model with native GH components, no code.',[],undefined,undefined,undefined,'rhino');
  const request=h.requests[0];
  const names=request.tools.map((tool:any)=>tool.function.name);
  expect(names).toContain('rhino_native_g1_search_components');
  expect(names).toContain('rhino_native_g1_apply_graph');
  expect(names).toContain('rhino_native_g1_solve_graph');
  expect(names.filter((name:string)=>name.startsWith('rhino_native_run_'))).toEqual([]);
  expect(JSON.stringify(request.messages)).toContain('USER REQUESTS NATIVE GRASSHOPPER COMPONENTS');
  expect(executed).not.toHaveBeenCalled();
 });
 it('does not hide Python for an explicitly code-based GH-adjacent task',async()=>{
  h.replies.push({content:'I will use the requested Python calculation.',toolCalls:[]});
  await setup().sendMessage('Use Python to calculate and display a mesh.',[],undefined,undefined,undefined,'rhino');
  expect(h.requests[0].tools.some((tool:any)=>tool.function.name==='rhino_native_run_python')).toBe(true);
  expect(JSON.stringify(h.requests[0].messages)).not.toContain('USER REQUESTS NATIVE GRASSHOPPER COMPONENTS');
 });
});


describe('bounded recovery after a structured GH solve failure',()=>{
 const failedSolve=()=>new Error(JSON.stringify({error:'The solution reported component errors',message:'component errors',statuses:[{name:'IronPython 2 Script',messages:[{level:'Error',text:"'Guid' object has no attribute 'X' [64:1]"}]}]}));
 it('inspects, makes one targeted graph edit, solves once and verifies within the same run',async()=>{
  h.replies.push(
   call('solve-first',{},'rhino_native_g1_solve_graph'),
   call('graph-diagnose',{},'rhino_native_g1_get_canvas_graph'),
   call('graph-correct',{operations:[{op:'update',id:'known-guid'}]},'rhino_native_g1_apply_graph'),
   call('solve-once-more',{},'rhino_native_g1_solve_graph'),
   call('graph-verify',{},'rhino_native_g1_get_canvas_graph'),
   {content:'The GH definition now solves and the graph was verified.',toolCalls:[]},
  );
  executed.mockImplementation(async(name:string)=>{
   if(name==='rhino_native_g1_solve_graph'&&executed.mock.calls.filter(([n])=>n===name).length===1)throw failedSolve();
   return name === 'rhino_native_g1_solve_graph'
    ? { ...graphReadReceipt, content: JSON.stringify({ solved: true, statuses: [] }) } : graphReadReceipt;
  });
  await setup().sendMessage('Please build this model with native GH components, no code.',[],undefined,undefined,undefined,'rhino');
  expect(executed.mock.calls.map(([name])=>name)).toEqual([
   'rhino_native_g1_solve_graph',
   'rhino_native_g1_get_canvas_graph',
   'rhino_native_g1_apply_graph',
   'rhino_native_g1_solve_graph',
   'rhino_native_g1_get_canvas_graph',
  ]);
  expect(h.requests).toHaveLength(6);
  expect(JSON.stringify(h.requests[1].messages)).toContain('GH_SOLVE_RECOVERY_V1');
  expect(JSON.stringify(h.requests[1].messages)).toContain('Guid');
  expect(last().status).toBe('completed');
 });
 it('returns a failed corrective solve to the model for diagnosis in the same turn',async()=>{
  h.replies.push(
   call('solve-first',{},'rhino_native_g1_solve_graph'),
   call('graph-diagnose',{},'rhino_native_g1_get_canvas_graph'),
   call('graph-correct',{operations:[{op:'update',id:'known-guid'}]},'rhino_native_g1_apply_graph'),
   call('solve-once-more',{},'rhino_native_g1_solve_graph'),
   explanation,
  );
  executed.mockImplementation(async(name:string)=>{
   if(name==='rhino_native_g1_solve_graph')throw failedSolve();
   return graphReadReceipt;
  });
  await setup().sendMessage('Please build this model with native GH components, no code.',[],undefined,undefined,undefined,'rhino');
  expect(executed.mock.calls.map(([name])=>name)).toEqual([
   'rhino_native_g1_solve_graph','rhino_native_g1_get_canvas_graph','rhino_native_g1_apply_graph','rhino_native_g1_solve_graph',
  ]);
  const evidence = expectRhinoFailureDiagnosis(4, 'rhino_native_g1_solve_graph', 'Please build this model with native GH components, no code.');
  expect(evidence).toContain('IronPython 2 Script');
  expect(evidence).toContain("'Guid' object has no attribute 'X' [64:1]");
  expect(last().content).toContain(explanation.content);
  expect(last().content).toContain('IronPython 2 Script');
  expect(last().content).toContain("'Guid' object has no attribute 'X' [64:1]");
 });
 it('does not start GH graph recovery for ordinary script/runtime errors',async()=>{
  h.replies.push(call('script', {script:'raise NameError()'},'rhino_native_run_python'),
   {content:'Could not confirm the write.',toolCalls:[]});
  executed.mockRejectedValue(new Error("NameError: name 'missing_value' is not defined"));
  await setup().sendMessage('Use Python to calculate and display a mesh.',[],undefined,undefined,undefined,'rhino');
  expect(executed).toHaveBeenCalledTimes(1);
  expect(h.requests).toHaveLength(2);
  expect(JSON.stringify(h.requests[1].messages)).not.toContain('GH_SOLVE_RECOVERY_V1');
  expect(last().content).toContain('无法确认');
  expect(last().status).toBe('error');
 });
});


describe('Rhino Chat semantically triages modeling goals and image complexity',()=>{
 it('applies the same native goal and geometry guidance to handles and supercars without product-name presets',async()=>{
  h.replies.push(
   {content:'I will infer the handle geometry from the design brief and choose the simplest fitting route.',toolCalls:[]},
   {content:'I will inspect the supercar form and identify which panels need freeform surfacing.',toolCalls:[]},
  );
  const runtime=setup();
  await runtime.sendMessage('Design a handle.',[],undefined,undefined,undefined,'rhino');
  await runtime.sendMessage('Design a supercar.',[],undefined,undefined,undefined,'rhino');
  for(const request of h.requests) {
   expect(JSON.stringify(request.messages)).toContain('RHINO_OFFICIAL_AGENT_V1');
   expect(JSON.stringify(request.messages)).toContain('choose solids, NURBS, SubD or Grasshopper from the actual geometry and intent');
   expect(JSON.stringify(request.messages)).not.toContain('RHINO_MODELING_INTENT_GATE_V4');
  }
 });
 it('adds image-first product and curvature assessment to a vague reference request',async()=>{
  h.replies.push({content:'I will first identify the product and visible surface families before choosing a modeling route.',toolCalls:[]});
  const runtime=setup();
  await runtime.sendMessage('Please recreate this.',[{id:'reference-image',type:'image',path:'C:/fixture/reference.png',mimeType:'image/png'}],undefined,undefined,undefined,'rhino');
  const messages=JSON.stringify(h.requests[0].messages);
  expect(messages).toContain('inspect their pixels, identify planar, axisymmetric and freeform regions');
  expect(messages).toContain('from the actual geometry and intent rather than product-name keywords');
  expect(messages).toContain('data:image/png;base64,reference-fixture');
  expect(messages).toContain('"detail":"high"');
 });
 it('keeps image-specific analysis out of unrelated requests without image pixels',async()=>{
  h.replies.push({content:'The document contains the requested layers.',toolCalls:[]});
  const runtime=setup();
  await runtime.sendMessage('List the document layers.',[],undefined,undefined,undefined,'rhino');
  const messages=JSON.stringify(h.requests[0].messages);
  expect(messages).toContain('Distinguish inspection, geometry creation and image rendering');
  expect(messages).not.toContain('RHINO_REFERENCE_IMAGE_ANALYSIS');
  expect(h.requests[0].messages.flatMap((message:any)=>Array.isArray(message.content)?message.content:[])
    .some((block:{type?:string})=>block.type==='image_url')).toBe(false);
 });
});


describe('Rhino web search is model-selected and continues into native work',()=>{
 it('exposes web_search without fixed user keywords and continues the same turn after a model-selected search',async()=>{
  h.replies.push(
   call('online-research',{query:'ergonomic handle design precedents materials form references'},'web_search'),
   {content:'I reviewed the references and will apply the relevant geometry in Rhino.',toolCalls:[]},
  );
  const runtime=setup();
  await runtime.sendMessage('Design a handle.',[],undefined,undefined,undefined,'rhino');
  const names=h.requests[0].tools.map((tool:any)=>tool.function.name);
  expect(names).toContain('web_search');
  expect(JSON.stringify(h.requests[0].messages)).toContain('RHINO_WEB_SEARCH_DECISION_V1');
  expect(executed).toHaveBeenCalledWith('web_search',expect.objectContaining({query:'ergonomic handle design precedents materials form references'}),expect.anything());
  expect(h.requests).toHaveLength(2);
  expect(JSON.stringify(h.requests[1].messages)).toContain('ergonomic handle design precedents');
  expect(last().status).toBe('completed');
 });
});


describe('local Rhino API preflight corrects the reported ObjectTable failure before host dispatch',()=>{
 it('dispatches only the final corrected script after two different local static rejections', async () => {
  const python = 'rhino_native_run_python';
  const corrected = 'import Rhino.Geometry as rg\ncap = rg.PipeCapMode.NONE';
  h.replies.push(
   call('bad-lookup', {script: 'import Rhino\nobj = __rhino_doc__.Objects.FindByObjectName("body")'}, python),
   call('bad-cap', {script: 'import Rhino.Geometry as rg\ncap = rg.PipeCapMode.None'}, python),
   call('corrected', {script: corrected}, python),
   { content: 'The corrected enum lookup ran.', toolCalls: [] },
  );
  executed.mockResolvedValueOnce(unchangedReceipt);
  await setup().sendMessage('Inspect the pipe cap mode.', [], undefined, undefined, undefined, 'rhino');
  expect(executed).toHaveBeenCalledOnce();
  expect(executed).toHaveBeenCalledWith(python, expect.objectContaining({script: corrected}), expect.anything());
  expect(last().toolCalls.map(tool => tool.status)).toEqual(['error', 'error', 'completed']);
  expect(JSON.parse(h.requests[2].messages.at(-1).content)).toMatchObject({ isError: true, output: {
    kind: 'rhino_native_script_preflight', dispatched: false, documentChanged: false, scriptExecuted: false,
    correctionTool: python, issues: [{ code: 'rhino_python_enum_none', line: 2 }],
  } });
  expect(last().status).toBe('completed');
 });
 it('rejects FindByObjectName before sending it to Rhino, then lets the model repair with FindByFilter once',async()=>{
  const invalid='import Rhino\nobj = __rhino_doc__.Objects.FindByObjectName("body")';
  const corrected='import Rhino\nsettings = Rhino.DocObjects.ObjectEnumeratorSettings()\nobjects = __rhino_doc__.Objects.FindByFilter(settings)\nmatches = [obj for obj in objects if obj.Attributes.Name == "body"]';
  h.replies.push(
   {content:'',toolCalls:[{id:'bad-object-name-api',name:'rhino_native_run_python',arguments:JSON.stringify({script:invalid})}]},
   {content:'',toolCalls:[{id:'corrected-object-name-api',name:'rhino_native_run_python',arguments:JSON.stringify({script:corrected})}]},
   {content:'The supported object lookup ran.',toolCalls:[]},
  );
  const runtime=setup();
  executed.mockResolvedValueOnce(unchangedReceipt);
  await runtime.sendMessage('Inspect the existing handle.',[],undefined,undefined,undefined,'rhino');
  expect(executed).toHaveBeenCalledOnce();
  expect(executed).toHaveBeenCalledWith('rhino_native_run_python',expect.objectContaining({script:corrected}),expect.anything());
  expect(executed).not.toHaveBeenCalledWith('rhino_native_run_python',expect.objectContaining({script:invalid}),expect.anything());
  expect(JSON.stringify(h.requests[1].messages)).toContain('ObjectTable.FindByObjectName');
  expect(JSON.stringify(h.requests[1].messages)).toContain('dispatched');
  expect(last().toolCalls.map(tool=>tool.status)).toEqual(['error','completed']);
  expect(last().status).toBe('completed');
 });
});

it('returns all cup API mistakes to the model before the first document edit and dispatches only the correction', async () => {
 const invalid = [
  'import Rhino.Geometry as rg',
  'doc = __rhino_doc__',
  'doc.Objects.AddBrep(body)',
  'ring = rg.Torus(rg.Circle(rg.Plane.WorldXY, 8.15), 0.0, 0.38)',
  'rim = rg.Brep.CreateFromTorus(rg.Circle(rg.Plane.WorldXY, 8.15), 0.38)',
  'handle = rg.Brep.CreatePipe(rail, 0.92, True, rg.PipeCapMode.Round, 0.001, 0.01)',
  'ridge = rg.Brep.CreatePipe(spiral, 0.24, True, rg.PipeCapMode.Round, 0.001, 0.01)',
 ].join('\n');
 const corrected = [
  'import Rhino.Geometry as rg',
  'rim = rg.Brep.CreateFromTorus(rg.Torus(rg.Plane.WorldXY, 8.15, 0.38))',
  'if rim and rim.IsValid and rim.IsSolid: __rhino_doc__.Objects.AddBrep(rim)',
 ].join('\n');
 h.replies.push(call('cup-unchecked', { script: invalid }, 'rhino_native_run_python'),
  call('cup-fixed', { script: corrected }, 'rhino_native_run_python'),
  { content: '已提交修正后的杯口。', toolCalls: [] });
 executed.mockResolvedValueOnce(writeReceipt);
 await setup().sendMessage('在 Rhino 中为杯子制作金色杯口。', [], undefined, undefined, undefined, 'rhino');
 expect(executed).toHaveBeenCalledOnce();
 expect(executed).toHaveBeenCalledWith('rhino_native_run_python', expect.objectContaining({ script: corrected }), expect.anything());
 const response = JSON.parse(last().toolCalls[0].resultJson!);
 expect(response).toMatchObject({ dispatched: false, documentChanged: false, scriptExecuted: false });
 expect(response.issues.map((item: {line: number}) => item.line)).toEqual([4, 5, 6, 7]);
 const feedback = JSON.stringify(h.requests[1].messages);
 expect(feedback).toContain('rhino_torus_requires_plane');
 expect(feedback).toContain('rhino_brep_requires_torus');
 expect(feedback).toContain('fitRail');
});

describe('Python 3 enum preflight preserves the one-correction workflow', () => {
 it.each(['rg.PipeCapMode.None', 'getattr(rg.PipeCapMode, "None")'])('corrects %s locally, then dispatches only the supported script', async expression => {
  const invalid = 'import Rhino.Geometry as rg\ncap = ' + expression;
  const corrected = 'import Rhino.Geometry as rg\ncap = rg.PipeCapMode.NONE';
  h.replies.push(
   { content: '', toolCalls: [{ id: 'bad-enum', name: 'rhino_native_run_python', arguments: JSON.stringify({ script: invalid }) }] },
   { content: '', toolCalls: [{ id: 'fixed-enum', name: 'rhino_native_run_python', arguments: JSON.stringify({ script: corrected }) }] },
   { content: 'The corrected enum lookup ran.', toolCalls: [] },
  );
  executed.mockResolvedValueOnce(unchangedReceipt);
  await setup().sendMessage('Inspect the pipe cap mode.', [], undefined, undefined, undefined, 'rhino');
  expect(executed).toHaveBeenCalledOnce();
  expect(executed).toHaveBeenCalledWith('rhino_native_run_python', expect.objectContaining({ script: corrected }), expect.anything());
  expect(JSON.stringify(h.requests[1].messages)).toContain('rhino_python_enum_none');
  expect(JSON.stringify(h.requests[1].messages)).toContain('rg.PipeCapMode.NONE');
  expect(last().toolCalls.map(tool => tool.status)).toEqual(['error', 'completed']);
  expect(last().status).toBe('completed');
 });
});


describe('app-enforced Rhino native failure diagnosis',()=>{
 const run=(args:Record<string,unknown>,id='script')=>call(id,args,'rhino_native_run_python');
 const inspect=()=>call('inspect',{},'rhino_native_g1_get_canvas_graph');
 const request=()=>setup().sendMessage('Create the geometry with Python.',[],undefined,undefined,undefined,'rhino');
 it.each(['correct', 'probe', 'replay', 'changed-document', 'missing-count', 'stale-after', 'second-failure'])('checks official MCP failure through its bound get_context (%s)',async scenario=>{
  const replay = scenario === 'replay', blocked = replay || scenario === 'changed-document' || scenario === 'missing-count';
  const read = 'rhino_native_get_context', python = 'rhino_native_run_python';
  const official: RhinoNativeTool[] = [
   { ...tools.find(tool => tool.name === python)!, transport: 'official-mcp', rawName: 'run_python' },
   { name: read, rawName: 'get_context', transport: 'official-mcp', description: 'Read document state',
     readOnly: true, destructive: false, inputSchema: { type: 'object', properties: {} } },
  ];
  const runtime = setup(undefined, { additionalTools(id, source) {
   if (source !== 'rhino') return [];
   registerRhinoNativeTools(id, official);
   return official.map(tool => ({ type: 'function' as const, function: {
    name: tool.name, description: tool.description, parameters: tool.inputSchema,
   } }));
  } });
  const first = 'build_with_cut()', changed = 'build_from_sections()';
  const context = (count: number) => ({ source: 'rhino', documentId: 12, officialMcp: true,
   content: JSON.stringify({ payload: { document: { objectCount: count, layerCount: 1 }, selection: [] } }) });
  const failed = new RhinoDocumentGeometryWriteError(new RhinoNativeMcpToolError('cavity result count 0'), {
   ...unchangedReceipt.geometryVerification, writeFailed: true, documentWriteWasDispatched: true, verifiedEmptyDraft: true,
  });
  executed.mockRejectedValueOnce(failed).mockResolvedValueOnce(scenario === 'missing-count'
    ? { ...context(0), content: '{"payload":{"selection":[]}}' } : context(scenario === 'changed-document' ? 1 : 0));
  h.replies.push(run({ script: first }), call('read', {}, read));
  const probes = scenario === 'probe' ? ['print(section_area())', 'print(clearance())'] : [];
  for (const [i, script] of probes.entries()) {
   executed.mockResolvedValueOnce({ ...unchangedReceipt, officialMcp: true });
   h.replies.push(run({ script }, 'measure-' + i));
  }
  h.replies.push(run({ script: replay ? first : changed }, 'repair'));
  if (scenario === 'second-failure') {
   executed.mockRejectedValueOnce(failed).mockResolvedValueOnce(context(0));
   h.replies.push(call('recheck', {}, read), run({ script: 'cut_opening_first()' }, 'repair2'));
  }
  if (!blocked) {
   executed.mockResolvedValueOnce({ ...writeReceipt, officialMcp: true }).mockResolvedValueOnce(context(scenario === 'stale-after' ? 0 : 1));
   h.replies.push(call('verify', {}, read));
  }
  h.replies.push({ content: 'Model verified.', toolCalls: [] });
  await runtime.sendMessage('Create the geometry with Python.', [], undefined, undefined, undefined, 'rhino');
  expect(executed.mock.calls.map(([name]) => name)).toEqual(blocked ? [python, read] : scenario === 'second-failure'
   ? [python, read, python, read, python, read] : [python, read, ...probes.map(() => python), python, read]);
  const evidence = JSON.parse(h.requests[1].messages.at(-1).content).output;
  expect(evidence.verificationAdvice.nextTools).toEqual([read]);
  expect(evidence.verificationAdvice.instruction).toContain('cavity result count 0');
  expect(last().status, last().content).toBe(blocked || scenario === 'stale-after' ? 'error' : 'completed');
  if (blocked && !replay) return;
  expect(JSON.stringify(h.requests[2].messages)).toContain('构造方法');
  if (replay) expect(last().content).toContain('定向修正');
  else {
   expect(executed).toHaveBeenNthCalledWith(3 + probes.length, python, { script: changed }, expect.anything());
   expect(JSON.parse(h.requests[scenario === 'second-failure' ? 5 : 3 + probes.length].messages.at(-1).content).verificationAdvice).toMatchObject({
    instruction: expect.stringContaining('只读验证'), nextTools: [read],
   });
  }
 });
 const difference = (operands: string) => [
  'import Rhino.Geometry as rg',
  'parts = rg.Brep.CreateBooleanDifference(' + operands + ', tol)',
  'if not parts or len(parts)!=1: raise Exception("private detail")',
 ].join('\n');
 const booleanError = () => confirmedWriteFailure('Traceback (DrawerGeometryStage):\n  File "<drawer-user-script>", line 3\nException: 未保存自由文本。');
 it.each([true,false])('tries changed Boolean constructions after verified zero-change failures, final repair succeeds=%s',async success=>{
  const operands = ['body, cutter', 'outer, inner', 'capped_body, extended_cutter', 'joined_outer, closed_inner',
    'outward_body, oriented_cutter', 'validated_shell, intersecting_cutter'];
  const scripts = operands.map(difference);
  const inventory=(id:string)=>call(id,{},'rhino_list_objects');
  for (const [index,script] of scripts.entries()) {
   if (index) h.replies.push(inventory('inspect-' + index));
   h.replies.push(run({script}, 'construct-' + index));
  }
  if(success) h.replies.push(inventory('verify'),{content:'已验证盒身。',toolCalls:[]});
  else h.replies.push(explanation);
  const inventoryReceipt = {source:'rhino',documentId:12,content:JSON.stringify({documentId:12,objects:[]})};
  let attempts=0;
  executed.mockImplementation(async name=>{
   if(name==='rhino_list_objects')return inventoryReceipt;
   if(++attempts===scripts.length && success)return writeReceipt;
   throw booleanError();
  });
  await request();
  expect(attempts).toBe(scripts.length);
  for(const [index,script] of scripts.entries()){
   expect(executed).toHaveBeenNthCalledWith(index*2+1,'rhino_native_run_python',{script},expect.anything());
  }
  expect(JSON.stringify(h.requests[1].messages)).toContain('valid closed outward solids');
  expect(last().status).toBe(success?'completed':'error');
  if(!success){
   expect(last().content).toContain('布尔差集');
   expect(last().content).toContain('0 个对象');
   expect(last().content).not.toMatch(/Traceback|未保存自由文本|private detail/);
  }
 });
 it('can inspect and correct a new confirmed mesh failure after verifying an earlier correction', async () => {
  const python = (id: string) => run({ script: id + '()' }, id);
  const graph = (id: string) => call(id, {}, 'rhino_native_g1_get_canvas_graph');
  h.replies.push(python('first'), graph('inspect-first'), python('fix-first'), graph('verify-first'),
    python('frame'), graph('inspect-frame'), python('fix-frame'), graph('verify-frame'), { content: 'Verified both parts.', toolCalls: [] });
  let writes = 0;
  executed.mockImplementation(async name => {
   if (name === 'rhino_native_run_python') {
    writes++;
    if (writes === 1) throw confirmedWriteFailure('first stage failed');
    if (writes === 3) throw confirmedWriteFailure('ValueError: B05_背面调节窗边框 mesh is not an outward solid');
   }
   return name === 'rhino_native_run_python' ? writeReceipt : graphReadReceipt;
  });
  await request();
  expect(executed.mock.calls.map(([name]) => name)).toEqual(
    Array.from({ length: 4 }, () => ['rhino_native_run_python', 'rhino_native_g1_get_canvas_graph']).flat(),
  );
  expect(JSON.stringify(h.requests[5].messages)).toContain('SolidOrientation()');
  expect(last().status).toBe('completed');
 });
 it('inspects first, corrects once and verifies before completion',async()=>{
  h.replies.push(run({script:'bad()'}),inspect(),{...run({script:'fixed()'},'fix'),content:'The error was caused by using the event as a point; inspection shows existing geometry is preserved.'},call('verify',{},'rhino_native_g1_get_canvas_graph'),{content:'The targeted correction passed read-only verification.',toolCalls:[]});
  executed.mockImplementation(async(name:string)=>{
   if(name==='rhino_native_run_python'&&executed.mock.calls.filter(([n])=>n===name).length===1)throw confirmedWriteFailure("AttributeError: 'RayShootEvent' object has no attribute 'Z'");
   return name === 'rhino_native_run_python' ? writeReceipt : graphReadReceipt;
  });
  await request();
  expect(executed.mock.calls.map(([name])=>name)).toEqual(['rhino_native_run_python','rhino_native_g1_get_canvas_graph','rhino_native_run_python','rhino_native_g1_get_canvas_graph']);
  expect(h.requests).toHaveLength(5);
  expect(JSON.stringify(h.requests[1].messages)).toContain('RHINO_NATIVE_FAILURE_DIAGNOSIS_V1');
  expect(JSON.stringify(h.requests[2].messages)).toContain('定向修正');
  expect(JSON.stringify(h.requests[3].messages)).toContain('只读验证');
  expect(last().status).toBe('completed');
 });
 it('blocks a hidden write from a model during the read-only stage',async()=>{
  h.replies.push(run({script:'bad()'}),run({script:'hidden_write()'},'hidden'),{content:'Stopped.',toolCalls:[]});
  executed.mockRejectedValue(confirmedWriteFailure('remote script error'));
  await request();
  expect(executed).toHaveBeenCalledTimes(1);
  expect(last().status).toBe('error');
  expect(last().content).toContain('尚未成功检查');
 });
 it('returns live inspection failure to the model without dispatching a correction',async()=>{
  h.replies.push(run({script:'bad()'}),inspect(),explanation);
  executed.mockRejectedValueOnce(confirmedWriteFailure('remote failure')).mockRejectedValueOnce(Error('cannot read the bound document'));
  await request();
  expect(executed.mock.calls.map(([name]) => name)).toEqual(['rhino_native_run_python', 'rhino_native_g1_get_canvas_graph']);
  const evidence = expectRhinoFailureDiagnosis(2, 'rhino_native_g1_get_canvas_graph', 'Create the geometry with Python.');
  expect(evidence).toContain('remote failure');
  expect(evidence).toContain('cannot read the bound document');
  expect(last().content).toContain(explanation.content);
  expect(last().content).toContain('Rhino 只读检查未完成');
  expect(last().content).toContain('remote failure');
  expect(last().toolCalls[last().toolCalls.length - 1]?.resultJson).toContain('cannot read the bound document');
 });
 it('rejects unchanged replay even after inspection succeeds',async()=>{
  h.replies.push(run({script:'bad()'}),inspect(),run({script:'bad()'},'replay'),{content:'Stopped.',toolCalls:[]});
  executed.mockImplementation(async(name:string)=>{if(name==='rhino_native_run_python')throw confirmedWriteFailure('remote failure');return name === 'rhino_native_run_python' ? writeReceipt : graphReadReceipt;});
  await request();
  expect(executed).toHaveBeenCalledTimes(2);
  expect(last().content).toContain('定向修正');
  expect(last().status).toBe('error');
 });
 it('returns a corrective write failure for model diagnosis without automatic replay',async()=>{
  h.replies.push(run({script:'bad()'}),inspect(),run({script:'fixed()'},'fix'),explanation);
  executed.mockImplementation(async(name:string)=>{if(name==='rhino_native_run_python')throw confirmedWriteFailure('still invalid');return name === 'rhino_native_run_python' ? writeReceipt : graphReadReceipt;});
  await request();
  expect(executed.mock.calls.map(([name]) => name)).toEqual(['rhino_native_run_python', 'rhino_native_g1_get_canvas_graph', 'rhino_native_run_python']);
  const evidence = expectRhinoFailureDiagnosis(3, 'rhino_native_run_python', 'Create the geometry with Python.');
  expect(evidence).toContain('still invalid');
  expect(last().content).toContain(explanation.content);
  expect(last().content).toContain('still invalid');
 });
 it('does not mark a diagnosis without live inspection as complete',async()=>{
  h.replies.push(run({script:'bad()'}),{content:'I think I fixed it.',toolCalls:[]});executed.mockRejectedValue(confirmedWriteFailure('remote failure'));
  await request();expect(last().status).toBe('error');expect(last().content).toContain('尚未成功检查');
  expect(last().content).not.toContain('I think I fixed it.');
 });
 it('shows the diagnosis with the failure while suppressing premature success claims and unverified artifacts', async () => {
  h.replies.push(run({script:'bad()'}), inspect(), {
    content: '已修改。The model is finished.\n请核对原文档的单位。\n[下载附件](sandbox:/tmp/model.3dm)\n```python\nbuild()\n```',toolCalls:[],
  });
  executed.mockRejectedValueOnce(confirmedWriteFailure('remote failure')).mockRejectedValueOnce(Error('cannot read the bound document'));
  await request();
  expect(last().status).toBe('error');
  expect(last().content).toContain('remote failure');
  expect(last().content).toContain('请核对原文档的单位。');
  expect(last().content).not.toMatch(/已修改|finished|下载附件|model\.3dm|build\(\)/);
 });
});


it('allows read-only discovery between inspection and correction',async()=>{
 h.replies.push(call('failed',{script:'bad()'},'rhino_native_run_python'),call('inspect',{},'rhino_native_g1_get_canvas_graph'),call('discover',{query:'exact required component'}),call('fix',{script:'fixed()'},'rhino_native_run_python'),call('verify',{},'rhino_native_g1_get_canvas_graph'),{content:'Verified',toolCalls:[]});
 executed.mockImplementation(async(name:string)=>{if(name==='rhino_native_run_python'&&executed.mock.calls.filter(([n])=>n===name).length===1)throw confirmedWriteFailure('bad member');return name === 'rhino_native_run_python' ? writeReceipt : graphReadReceipt;});
 await setup().sendMessage('Create this with Python',[],undefined,undefined,undefined,'rhino');
 expect(executed).toHaveBeenCalledTimes(5);expect(last().status).toBe('completed');
});
it('blocks a second write in the same correction batch before dispatch',async()=>{
 h.replies.push(call('failed',{script:'bad()'},'rhino_native_run_python'),call('inspect',{},'rhino_native_g1_get_canvas_graph'),{content:'One correction only',toolCalls:[{id:'fix-1',name:'rhino_native_run_python',arguments:JSON.stringify({script:'fixed()'})},{id:'fix-2',name:'rhino_native_run_python',arguments:JSON.stringify({script:'again()'})}]}, {content:'Stopped.',toolCalls:[]});
 executed.mockImplementation(async(name:string)=>{if(name==='rhino_native_run_python'&&executed.mock.calls.filter(([n])=>n===name).length===1)throw confirmedWriteFailure('bad member');return name === 'rhino_native_run_python' ? writeReceipt : graphReadReceipt;});
 await setup().sendMessage('Create this with Python',[],undefined,undefined,undefined,'rhino');
 expect(executed.mock.calls.map(([name])=>name)).toEqual(['rhino_native_run_python','rhino_native_g1_get_canvas_graph','rhino_native_run_python']);expect(last().status).toBe('error');
});


describe('Rhino view and save acceptance through the installed DSH worker', () => {
  it('persists the verified write and failed view, then refuses same-round save and premature success', async () => {
    const script = 'rhino_native_run_python';
    const zoom = 'rhino_native_zoom_to_layer';
    const save = 'rhino_native_save_doc';
    executed.mockImplementation(async name => {
      if (name === script) return writeReceipt;
      if (name === zoom) throw new Error('No matching native MCP document');
      throw new Error('An unverified save must never reach Rhino');
    });
    h.replies.push({ content: '', toolCalls: [
      ...call('build', { script: 'fixture_build()' }, script).toolCalls,
      ...call('zoom', { layer: 'Housing' }, zoom).toolCalls,
      ...call('save', {}, save).toolCalls,
      ...call('finish', { summary: 'The model was saved.' }, 'finish_task').toolCalls,
    ] });

    await setup().sendMessage('帮我建一个桌面摄像头，缩放到图层并保存文档。', [], undefined, undefined, undefined, 'rhino');

    expect(h.requests).toHaveLength(1);
    expect(executed.mock.calls.map(([name]) => name)).toEqual([script, zoom]);
    const final = last();
    expect(final.status).toBe('error');
    expect(final.content).toContain('模型几何已写入，并通过结构检查');
    expect(final.content).not.toContain('The model was saved.');
    const [written, failedView, rejectedSave, finish] = final.toolCalls;
    expect(JSON.parse(written.resultJson!)).toMatchObject({
      geometryVerification: { status: 'passed', documentChanged: true, addedCount: 1 },
    });
    expect(failedView.resultJson).toContain('No matching native MCP document');
    expect(JSON.parse(rejectedSave.resultJson!)).toMatchObject({ kind: 'dsh_rhino_guard', dispatched: false });
    expect(JSON.parse(finish.resultJson!)).toMatchObject({ incomplete: true });
    for (const receipt of [written, failedView, rejectedSave, finish]) {
      expect(h.invoke).toHaveBeenCalledWith('chat_upsert_tool_call', { call: expect.objectContaining({
        id: receipt.id, status: receipt.status, resultJson: receipt.resultJson,
      }) });
    }
  });
});

describe('reference-modeling visual review in the actual Chat runtime',()=>{
 const python='rhino_native_run_python';const view=RHINO_REFERENCE_REVIEW_TOOL;
 const reference={id:'ref-shape-review',type:'image' as const,path:'C:/fixture/review.png'};
 const send=()=>setup(async () => inlinePng(referencePixels)).sendMessage('根据参考图帮我建模',[reference],undefined,undefined,undefined,'rhino');
 const pass=()=>call('pass',{status:'complete',issues:[],correctionPlan:'',blockedReason:''},DSH_RHINO_VISUAL_REVIEW_TOOL);
 const improve=(id='more')=>call(id,{status:'needs_improvement',issues:['握把与外壳过渡太直'],correctionPlan:'重做侧面控制截面及导轨，替换该过渡面',blockedReason:''},DSH_RHINO_VISUAL_REVIEW_TOOL);
 const text=(content:string)=>({content,toolCalls:[]});
  const referencePixels = 'iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAABf0lEQVR4nO3Ry1EDQRBEQZnBAQvkH3dsxQxOsgDQZ4fansqKZ0BH5+XborukD2gfgPAAhAcgPADhAQgPQHgAwgMQHoDwAIQHIDwA4T0A8PbxqTsDAKA7AAC6AwCgOwAAugMAoDsAAH7u6/36e/H3bQvw5+u3YTgdwEOv34DhXABPf3+uwVkAXnz9XAYAAA79/jiDPMDh359lAKAbYNH3BxkAKAZY+v0pBgAAAAAAAAAAAAAAAAAAAACA/wJYbRB/LoD8f88OsM4g/lkA+efOAFhhEH/rMIBjDeI/BZB/6zyAQxji3xwP8IpB/JWbADzBEH/ihgB3MsTftzlAQwAAdAcAQHcAAHQHAEB3AAB0BwBAdwAAdAcAQHcAAHQHAEB3AAB0BwBAdwAAdAcAQHcAAHQHAEB3AAB0BwBAdwAAdAcAQHcAAHQHAEB3AAB0BwBAdwAAdAcAQHcAAHS3BMBWDEB4AMIDEB6A8ACEByA8AOEBCA9AeADCAxAegPAAhHcDui9/YiE0S9EAAAAASUVORK5CYII=';
  const viewportPixels = 'iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAABbklEQVR4nO3Ru1HEUBREwQ0EC5McCYA0MTEhASIA9iNx9XS66gQwNX35+PzSYJfxBfEAAGgHAEA7AADaAQDQDgCAdgAAtLsB4Pn1TVcGAEA7AADaAQDQDgCAdgAAtAMA4Ofen15+b/y+0wL8ef1pGA4HcNP1J2A4FsDd769rcBSAB69flwEAgE3fX85gHmDz99cyANAG2On9hQwAhAF2fX8VAwAAAAAAAAAAAAAAAAAAAADAfwHsbTB+LoD5f48OsJ/B+LMA5s9dA2APg/FbFwPY1mD8UwDzt64HsAnD+JvLAzxiMH7lSQDuYBg/8YQAVzKM33dygEIAALQDAKAdAADtAABoBwBAOwAA2gEA0A4AgHYAALQDAKAdAADtAABoBwBAOwAA2gEA0A4AgHYAALQDAKAdAADtAABoBwBAOwAA2gEA0A4AgHYAALQDAKAdAADtdgHQHgEA0A4AgHYAALQDAKAdAADtAABoB2C4bw5WO04KHXTAAAAAAElFTkSuQmCC';
  const shot = { source: 'rhino', documentId: 12, content: 'Current model', transientRhinoImages: [{ mimeType: 'image/png', data: viewportPixels }] };
  const inlinePng = (pixels: string) => `data:image/png;base64,${pixels}`;
  const headlessRevision = 'plugin:9:' + 'a'.repeat(64);
  it.each(['review', 'same-batch', 'older-view', 'repeat', 'stop', 'no-preview', 'no-tool', 'premature-write', 'refine', 'empty-geometry', 'corrected-preflight',
    'resume with error screenshot', 'resume named edit after clarification', 'resume after script failures', 'resume after reviewed script failures', 'empty draft trial', 'empty encrypted draft',
    'deliver as-is after a review', 'deliver as-is short request',
    'C# to Python', 'C# to Python early review', 'C# to Python unverified', 'C# to Python resumed', 'draft verifier unavailable', 'draft changed'] as const)(
    'requires one read-only official reference check before accepting an early finish (%s)', async scenario => {
      const transport = h.invoke.getMockImplementation()!;
      const verificationIssue = scenario === 'draft verifier unavailable' || scenario === 'draft changed';
      const noReminder = ['stop', 'no-preview', 'no-tool'].includes(scenario) || verificationIssue;
      const fileConflict = scenario === 'empty encrypted draft'
        ? { checkpointWarning: { code: 'RHINO_CHECKPOINT_FILE_UNVERIFIED', hostVerified: false, reportedBytes: 4200, hostBytes: 4901 } } : undefined;
      const empty = scenario === 'empty-geometry' || !!fileConflict;
      const trial = scenario === 'empty draft trial';
      const crossLanguage = scenario.startsWith('C# to Python');
      const earlyReview = scenario === 'C# to Python early review';
      const unverified = scenario === 'C# to Python unverified';
      const resumedRepair = scenario === 'C# to Python resumed';
      const observedViews: string[] = [];
      const resumeCorrection = scenario === 'resume after reviewed script failures';
      const recover = scenario === 'resume after script failures' || resumeCorrection;
      const asIs = scenario.startsWith('deliver as-is');
      const resume = asIs || recover || scenario === 'resume with error screenshot' || scenario === 'resume named edit after clarification';
      const workspaceId = '1ea58a27-350d-4552-b018-94e48b0c3ee1';
      let failureId: string | undefined;
      const target = { transport: 'official-mcp', slotId: 'review', pid: 135, port: 10503, documentId: 12,
        processToken: '638000000000000000', owned: true, version: '9' };
      const actions: string[] = [];
      const viewport = 'rhino_native_get_viewport_image';
      const file = { id: 'review', name: 'review.3dm', format: '3dm', path: 'C:/fixture/review.3dm' };
      let snapshot = resume ? { ...beforeWrite, objectCount: 1, objects: [{ ...bodyPart, fingerprint: 'old-body', volume: 48,
        geometryType: 'Rhino.Geometry.Brep', isSolid: true, isValid: true, solidOrientation: 'Outward',
        bboxValid: true, min: [-10,-4,-3], max: [10,4,3] }] } : beforeWrite;
      h.invoke.mockImplementation(async (command, args) => {
        if (command === 'desktop_harness_permission') return 'full';
        if (verificationIssue && command === 'desktop_runtime_verify_artifact' && args.reference === file.path) {
          expect(args.kind).toBe('rhino');
          if (scenario === 'draft verifier unavailable') throw new Error('原生文件验收回执无效');
          const observedRevision = args.expectedRevision ? 'changed' : 'original';
          return { reference: file.path, exists: true, readable: true, observedRevision,
            readbackVerified: true, readbackRevision: observedRevision, geometryValid: true };
        }
        if (command !== 'desktop_rhino_official_mcp') return transport(command, args);
        const request = args.request;
        actions.push(request.name ?? request.action);
        if (request.action === 'prepare' && resume) {
          expect(args.workspaceId).toBe(workspaceId);
          expect(request).toMatchObject({ mode: 'draft', requestedMajor: 9, useExistingWorkspace: true });
        }
        if (request.action === 'prepare') return {
          accountId: 'a'.repeat(64), mode: 'draft', target, emptyRetryVersion: 1, partialRepairVersion: 1, hasExistingRevision: resume,
          context: { identity: { documentId: 12, objectCount: resume ? 1 : 0 } },
          tools: [
            { name: 'run_python', inputSchema: { type: 'object', properties: { script: { type: 'string' } } } },
            ...(crossLanguage ? [{ name: 'run_csharp', inputSchema: { type: 'object', properties: { script: { type: 'string' } } } }] : []),
            { name: 'get_context', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
            ...(scenario === 'no-tool' ? [] : [
              { name: 'get_viewport_image', inputSchema: { type: 'object', properties: { view: { type: 'string' } } }, annotations: { readOnlyHint: true } },
            ]),
          ],
        };
        const base = { target, mode: 'draft', outcome: 'completed', operationId: 'native-' + request.callId };
        const result = (payload: object) => ({ content: [{ type: 'text', text: JSON.stringify({ payload }) }] });
        if (request.name === 'get_context') return { ...base, result: result({ document: { objectCount: snapshot.objectCount, layerCount: 7 } }) };
        if (request.name === 'run_python' || request.name === 'run_csharp') {
          const beforeSnapshot = snapshot;
          if (empty && request.args.script === 'print(doc.Objects.Count)') return { ...base, toolOutcome: 'completed',
            beforeSnapshot, afterSnapshot: snapshot, result: result({ stdout: '0' }) };
          if (trial && request.args.script.includes('curve is not None')) return { ...base, toolOutcome: 'completed',
            beforeSnapshot, afterSnapshot: snapshot, result: result({ stdout: 'curve valid' }) };
          if (request.name === 'run_csharp' || ((empty || trial) && !failureId) || (recover && request.args.script !== 'fix_panel()')) {
            failureId = request.callId;
            const readback = { ...snapshot, verified: true };
            const message = crossLanguage ? 'Compile Error'
              : trial ? "'NoneType' object has no attribute 'IsValid'"
              : empty ? "type object 'Brep' has no attribute 'CreateFromExtrusion'"
              : request.args.script === 'sample_panel()' ? 'Missing front sample 6.900 74.000'
              : 'Rhino.DocObjects.ObjectAttributes value cannot be converted to System.Boolean in method Boolean Replace(System.Guid, Rhino.Geometry.Brep, Boolean)';
            return { ...base, toolOutcome: 'completed', beforeSnapshot, afterSnapshot: snapshot, readback,
              ...fileConflict, ...(empty && { emptyGeometryVerified: true, emptyGeometryLayerCount: 7 }),
              ...(trial && { emptyDraftUnchanged: true }),
              result: result({ error: 'Failed', message }),
              checkpoint: { ...base, operationId: base.operationId + ':checkpoint', readback, sourceState: {
                pid: target.pid, processToken: target.processToken, documentId: target.documentId,
                pathPreserved: true, pathBefore: '', pathAfter: '', modifiedPreserved: true, modifiedBefore: !trial, modifiedAfter: !trial,
              } } };
          }
          if (empty) {
            expect(request.emptyRetryOf).toBe(failureId);
            expect(request.args).not.toHaveProperty('emptyRetryOf');
            expect(request.args.script).not.toContain('CreateFromExtrusion');
          }
          snapshot = { ...beforeWrite, objectCount: 1, objects: [{ ...bodyPart, geometryType: 'Rhino.Geometry.Brep', volume: 48,
            fingerprint: request.callId, isSolid: true, isValid: true, solidOrientation: 'Outward', bboxValid: true, min: [-10,-4,-3], max: [10,4,3] }] };
          const readback = { ...snapshot, verified: true };
          return { ...base, toolOutcome: 'completed', beforeSnapshot, afterSnapshot: snapshot, readback,
            ...fileConflict, ...(empty && { emptyRetryVerified: true, emptyGeometryLayerCount: 7 }),
            checkpoint: { ...base, operationId: base.operationId + ':checkpoint', readback },
            result: { content: [{ type: 'text', text: 'body created' }] } };
        }
        if (trial && request.name === 'get_viewport_image') observedViews.push(request.args.view);
        if (request.name === 'get_viewport_image') return { ...base,
          result: { content: [{ type: 'image', mimeType: 'image/png', data: viewportPixels }] } };
        if (request.action === 'exportModel') return { ...base, readback: { ...snapshot, verified: true }, files: [file] };
        throw new Error('Unexpected Rhino request');
      });
      const runtime = setup(async image => image.id === 'side' || image.id === 'error-shot'
        ? 'reference-images/' + image.id + '.png' : inlinePng(referencePixels), {
        productProfile: 'chat', conversationScope: 'desktop', getActiveCanvasId: () => 'review',
        prepareCanvasRhinoTurn: (id, text, continuation) => liveBridge.prepareCanvasRhinoTurn(id, 'review', text, continuation),
        additionalTools: getRhinoTools, executeTool: withRhinoTools(executed, 'review'),
      });
      const finish = (id: string) => call(id, { summary: '已完成建模。' }, 'finish_task');
      const preview = (id: string, view?: string) => call(id, view ? { view } : {}, viewport);
      if (asIs) {
        const { id: conversationId } = await runtime.newConversation('搭扣复核');
        localStorage.setItem(`rhino-official-workspace-v1:${conversationId}:review`, JSON.stringify({ workspaceId, mode: 'draft' }));
        h.messages.set('parts', { id: 'parts', conversationId, role: 'user', createdAt: 1, status: 'completed', toolCalls: [],
          content: '请用 Rhino 9 按两张参考图继续优化原草稿的搭扣外壳，必要时修正。',
          attachments: ['front', 'side'].map(id => ({ id, type: 'image', messageId: 'parts', path: id + '.png', createdAt: 1 })) });
        h.messages.set('previous', { id: 'previous', conversationId, role: 'assistant', status: 'error', createdAt: 2,
          content: '已保留原草稿。', attachments: [], toolCalls: [{ id: 'prior', messageId: 'previous',
            toolName: 'rhino_native_get_context', status: 'completed', createdAt: 2, argumentsJson: '{}' }] });
        h.replies.push(call('check', {}, 'rhino_native_get_context'), preview('angle', 'perspective'),
          preview('side', 'right'), improve(), text('外观全部一致。'));
        await runtime.sendMessage(scenario === 'deliver as-is short request'
          ? '用 Rhino 9 只检查原草稿，按原来两张参考图复核透视图和右视图。不要修改几何，按当前状态交付可编辑的 3DM。'
          : '用 Rhino 9 验收本会话原独立草稿，按原来两张参考图复核透视图和右视图。无需再加新造型，按当前状态交付可编辑的 3DM。',
          [], undefined, undefined, undefined, 'desktop', conversationId);
        const answer = last();
        expect(actions, answer.content).toEqual(['prepare', 'get_context', 'get_viewport_image', 'get_viewport_image', 'exportModel']);
        expect(answer.status, answer.content).toBe('completed');
        expect(answer.content).toContain('外观验收未通过');
        expect(answer.content).toContain('握把与外壳过渡太直');
        expect(answer.content).toContain('已交付 3DM 工作稿');
        expect(answer.content).toContain('共 1 个对象');
        expect(answer.content).not.toMatch(/外观全部一致|需要该版本的新视口|本轮只核验原稿/);
        const saved = answer.toolCalls.find(c => c.toolName === 'rhino_headless_export');
        expect(JSON.parse(saved!.resultJson!)).toMatchObject({ draft: true, desktopVerification: 'passed' });
        return;
      }
      if (resume) h.replies.push(preview('draft-preview'), improve('draft-review'));
      if (scenario === 'corrected-preflight') h.replies.push(call('invalid-scale', {
        script: 'import Rhino.Geometry as rg\nxf=rg.Transform.Scale(rg.Point3d.Origin,2,3,4)\ndoc.Objects.AddBrep(body)'
      }, python));
      if (empty) h.replies.push(
        call('probe', { script: 'print(doc.Objects.Count)' }, python),
        call('initial', { script: 'import Rhino\ndoc.Layers.Add(layer)\nbody = Rhino.Geometry.Brep.CreateFromExtrusion(curve, direction, True)\ndoc.Objects.AddBrep(body)' }, python),
        call('inspect', {}, 'rhino_native_get_context'),
        call('correct', { script: 'import Rhino\nidx = doc.Layers.FindByFullPath(name, -1)\nex = Rhino.Geometry.Extrusion.Create(curve, height, True)\ndoc.Objects.AddExtrusion(ex, attrs)' }, python),
        call('check', {}, 'rhino_native_get_context'));
      else if (trial) h.replies.push(
        call('failed', { script: 'curve = interpolate(points)\nprint(curve.IsValid)' }, python),
        call('inspect', {}, 'rhino_native_get_context'),
        call('probe', { script: 'curve = nurbs(points)\nprint(curve is not None and curve.IsValid)' }, python),
        call('build', { script: 'doc.Objects.AddBrep(body)' }, python),
        call('check', {}, 'rhino_native_get_context'));
      else if (recover) h.replies.push(finish('early'),
        call('sample', { script: 'sample_panel()' }, python), call('inspect', {}, 'rhino_native_get_context'),
        ...(resumeCorrection ? [text('第一次构造未写入，已检查文档。')] : []),
        call('replace', { script: 'replace_panel()' }, python), call('recheck', {}, 'rhino_native_get_context'),
        ...(resumeCorrection ? [text('只读核对已完成，原草稿没有变化。')] : []),
        call('fix', { script: resumeCorrection ? { code: 'fix_panel()' } : 'fix_panel()' }, python), call('check', {}, 'rhino_native_get_context'));
      else h.replies.push(call('build', { script: 'doc.Objects.AddBrep(body)' }, python));
      if (earlyReview) h.replies.push(call('read-methods', { resourcePath: 'references/modeling-methods.md' }, RHINO_MODELING_SKILL_RESOURCE_TOOL));
      if (scenario === 'older-view') h.replies.push(preview('stale'));
      if (trial) h.replies.push(preview('perspective', 'perspective'));
      if (!recover) h.replies.push(scenario === 'same-batch'
        ? { content: '', toolCalls: [...preview('view').toolCalls, ...finish('early').toolCalls] } : finish('early'));
      if (scenario === 'repeat') h.replies.push(finish('again'));
      else if (!noReminder) {
        if (scenario === 'premature-write') h.replies.push(call('extra', { script: 'doc.Objects.AddBrep(other)' }, python));
        if (scenario !== 'same-batch') h.replies.push(preview('view', trial ? 'right' : undefined));
        if (scenario === 'refine') h.replies.push(improve(), call('edit', { script: 'doc.Objects.Replace(bodyId, adjusted)' }, python), preview('renewed'));
        if (crossLanguage) h.replies.push(improve(),
          call('edit', { script: 'doc.Objects.Replace(bodyId, adjusted);' }, 'rhino_native_run_csharp'),
          call('inspect', {}, 'rhino_native_get_context'),
          ...(earlyReview ? [preview('unchanged'), improve('premature')] : []),
          call('fix', { script: 'doc.Objects.Replace(bodyId, corrected)' }, python),
          ...(unverified || resumedRepair ? [finish('skipped-check'), finish('again')] : []),
          ...(unverified ? [text('任务未完成。')] : [call('verify', {}, 'rhino_native_get_context'), preview('renewed')]));
        if (!unverified) h.replies.push(async req => {
          const images = req.messages.flatMap(m => Array.isArray(m.content)
            ? m.content.filter(p => p.type === 'image_url').map(p => p.image_url.url) : []);
          expect(images[0]).toBe(inlinePng(referencePixels));
          if (resume) expect(images.filter(url => url !== inlinePng(viewportPixels))).toEqual([inlinePng(referencePixels), 'reference-images/side.png']);
          expect(images[images.length - 1]).toBe(inlinePng(viewportPixels));
          return pass();
        }, resumedRepair ? text('已完成建模和外观检查。') : finish('done'));
      }
      const limit = scenario === 'stop' || verificationIssue ? '，不要继续' : scenario === 'no-preview' ? '，不要截图' : '';
      if (resume) {
        const { id: conversationId } = await runtime.newConversation('剃须刀');
        localStorage.setItem(`rhino-official-workspace-v1:${conversationId}:review`, JSON.stringify({ workspaceId, mode: 'draft' }));
        const brief: ChatMessage = { id: 'brief', conversationId, role: 'user', createdAt: 1, status: 'completed', toolCalls: [],
          content: '请调用 Rhino 9 在独立草稿里，按两张参考图继续建模这把剃须刀。保留已有图层，修正上次脚本错误。只用官方 Rhino MCP。',
          attachments: ['front', 'side'].map(id => ({ id, type: 'image', messageId: 'brief', path: id + '.png', createdAt: 1 })) };
        h.messages.set(brief.id, brief);
        h.messages.set('error', { ...brief, id: 'error', role: 'assistant', status: 'error', createdAt: 2,
          content: '无法确认写入，已保留现有文档。', attachments: [], toolCalls: [{
            id: 'prior', messageId: 'error', toolName: 'rhino_native_get_context', status: 'completed', createdAt: 2, argumentsJson: '{}' }] });
        const report = '继续   不要只读，帮我改';
        const screenshot = { id: 'error-shot', type: 'image' as const, path: 'error.png' };
        if (scenario === 'resume named edit after clarification') {
          h.messages.set('report', { ...brief, id: 'report', content: report, createdAt: 3,
            attachments: [{ ...screenshot, messageId: 'report', createdAt: 3 }] });
          h.messages.set('clarification', { ...brief, id: 'clarification', role: 'assistant', createdAt: 4,
            content: '要改截图还是剃须刀？', attachments: [] });
          await runtime.sendMessage('继续改剃须刀', [], undefined, undefined, undefined, 'desktop', conversationId);
        } else {
          await runtime.sendMessage(report, [screenshot], undefined, undefined, undefined, 'desktop', conversationId);
        }
        const first = h.requests[0]?.messages as DshTurnRequest['messages'];
        expect(first, last().content).toBeDefined();
        expect(first.flatMap(m => Array.isArray(m.content)
          ? m.content.filter(p => p.type === 'image_url').map(p => p.image_url.url) : []))
          .toEqual([inlinePng(referencePixels), 'reference-images/side.png']);
      } else if (trial) await runtime.sendMessage('请用 Rhino 9 在独立草稿里按两张参考图建模这把黄绿色剃须刀。建好后用透视图和侧视图对照参考图检查，必要时修正，交付可编辑的 3DM 文件。不要改动已经打开的其他文档。',
        [reference, { id: 'side', type: 'image', path: 'side.png' }]);
      else await runtime.sendMessage('用犀牛9根据参考图建模' + limit, [reference]);
      const answer = last();
      const initial = (h.requests[0].messages as DshTurnRequest['messages']).map(m => String(m.content)).join('\n');
      expect(initial.split(RHINO_PRODUCT_MODELING_INSTRUCTION)).toHaveLength(2);
      expect(initial.split(RHINO_REFERENCE_IMAGE_ANALYSIS_INSTRUCTION)).toHaveLength(2);
      for (const method of ['analytic solids', 'NURBS', 'SubD', 'Grasshopper']) expect(initial).toContain(method);
      expect(initial).not.toContain('rg.LoftType.Normal, False');
      if (resumeCorrection) {
        expect(answer.toolCalls.find(c => c.argumentsJson.includes('fix_panel()'))?.argumentsJson).toBe('{"script":"fix_panel()"}');
        expect(h.requests.some(req => JSON.stringify(req.messages).includes('previousVisualReview'))).toBe(true);
      }
      expect(initial).not.toMatch(/roundedRectangleSections|cutterExtension|stage\.require_groove/);
      const reminders = answer.toolCalls.filter(c => c.toolName === 'finish_task' && c.status === 'error');
      if (crossLanguage) {
        expect(answer.toolCalls.find(c => c.id === failureId)?.status, answer.content).toBe('error');
        const done = answer.toolCalls.find(c => c.toolName === 'finish_task' && c.status === 'completed');
        expect(JSON.parse(done?.resultJson || '{}'), answer.content).toMatchObject({ incomplete: unverified || resumedRepair });
        if (unverified) {
          expect(answer.status).toBe('error');
          expect(answer.content).toMatch(/只读验证|核对/);
          expect(actions).toEqual(['prepare', 'run_python', 'get_viewport_image', 'run_csharp', 'get_context', 'run_python', 'exportModel']);
          return;
        }
      }
      expect(reminders, answer.content).toHaveLength(noReminder ? 0 : resumedRepair ? 2 : 1);
      expect(h.replies, answer.content).toHaveLength(0);
      if (recover) expect(JSON.parse(reminders[0].resultJson!)).toMatchObject({
        nextTools: [python], error: expect.stringContaining('握把与外壳过渡太直'),
      });
      else if (!noReminder) expect(JSON.parse(reminders[0].resultJson!)).toMatchObject({
        nextTools: [scenario === 'same-batch' ? DSH_RHINO_VISUAL_REVIEW_TOOL : viewport], error: expect.stringContaining('只读'),
      });
      if (scenario === 'repeat' || noReminder) {
        expect(actions).toEqual(['prepare', 'run_python', 'exportModel']);
        expect(answer.status).toBe('error');
        expect(answer.content).toContain('3DM 工作稿');
        const draft = answer.toolCalls.find(c => c.toolName === 'rhino_headless_export');
        expect(JSON.parse(draft!.resultJson!)).toMatchObject({ draft: true, readback: { verified: true, objectCount: 1 },
          desktopVerification: scenario === 'draft verifier unavailable' ? 'unverified' : scenario === 'draft changed' ? 'failed' : 'passed' });
        expect(answer.content).toContain('3DM 工作稿「Rhino 工作稿.3dm」');
        expect(answer.content).toContain('1 个对象');
        expect(answer.content.split('Rhino 工作稿.3dm')).toHaveLength(2);
        expect(answer.content.includes('桌面端独立核验已通过')).toBe(!verificationIssue);
        if (verificationIssue) {
          expect(answer.content).toContain('已附上 3DM 工作稿');
          expect(answer.content).toContain(scenario === 'draft verifier unavailable' ? '独立核验未返回有效结果' : '内容已变化');
          expect(answer.content).not.toMatch(/3DM 导出或重读未完成|Error:|已完成建模/);
          expect(draft?.status).toBe('completed');
          expect(answer.toolCalls.filter(c => c.toolName === 'rhino_headless_export')).toHaveLength(1);
        }
        expect(h.requests).toHaveLength(noReminder ? 2 : 3);
        return;
      }
      if (empty) expect(JSON.parse(answer.toolCalls.find(c => c.id === failureId)!.resultJson!)).toMatchObject({
        geometryVerification: { emptyGeometryVerified: true, writeFailed: true, beforeObjectCount: 0, afterObjectCount: 0 },
        partialWriteEvidence: { missingType: 'Brep', missingMember: 'CreateFromExtrusion', emptyGeometryLayerCount: 7 },
      });
      if (fileConflict) expect(JSON.parse(answer.toolCalls.find(c => c.id === failureId)!.resultJson!)).toMatchObject(fileConflict);
      if (trial) expect(JSON.parse(answer.toolCalls.find(c => c.id === failureId)!.resultJson!)).toMatchObject({
        geometryVerification: { verifiedEmptyDraft: true, unchangedDraftTarget: target, writeFailed: true, beforeObjectCount: 0, afterObjectCount: 0 },
      });
      if (trial) {
        expect(observedViews).toEqual(['perspective', 'right']);
        expect(JSON.parse(reminders[0].resultJson!).error).toContain('侧视图');
        expect(JSON.parse(reminders[0].resultJson!).error).not.toContain('透视图');
      }
      expect(actions, answer.content).toEqual(['prepare', ...(resume ? ['get_viewport_image'] : []), 'run_python',
        ...(trial ? ['get_context', 'run_python', 'run_python', 'get_context', 'get_viewport_image'] : []),
        ...(recover ? ['get_context', 'run_python', 'get_context', 'run_python', 'get_context'] : []),
        ...(empty ? ['run_python', 'get_context', 'run_python', 'get_context'] : []), 'get_viewport_image',
        ...(scenario === 'older-view' ? ['get_viewport_image'] : []),
        ...(crossLanguage ? ['run_csharp', 'get_context', ...(earlyReview ? ['get_viewport_image'] : []), 'run_python', 'get_context', 'get_viewport_image'] : []),
        ...(scenario === 'refine' ? ['run_python', 'get_viewport_image'] : []), 'exportModel']);
      expect(answer.status, answer.content).toBe('completed');
      expect(answer.content).toContain(file.path);
    });

  it.each(['reviewed', 'early finish', 'export failed', 'review only', 'short build request', 'nine refs', 'ten refs', 'unreadable third', 'inline budget', 'other canvas', 'different objects', 'new topic', 'unbound claim', 'already exported'] as const)(
    'resumes legacy three-image home Chat on bare 继续 (%s)', async mode => {
      const canvas = 'home-canvas';
      const workspace = '1ea58a27-350d-4552-b018-94e48b0c3ee1';
      const objects = [
        nativePart('S形主体', bodyPart.id, 'Brep'), nativePart('左钢丝弹扣', wingPart.id, 'Brep'),
        nativePart('右钢丝弹扣', 'c1111111-1111-4111-8111-111111111111', 'Brep'),
      ];
      const actions: string[] = [];
      const file = { id: 'buckle', name: '卡扣.3dm', format: '3dm', path: 'C:/fixture/buckle.3dm' };
      const transport = h.invoke.getMockImplementation()!;
      h.invoke.mockImplementation((command, args) => {
        if (command !== 'rhino_headless_mcp_call') return transport(command, args);
        expect(args.workspaceId).toBe(workspace);
        actions.push(args.tool);
        if (args.tool === 'context' || args.tool === 'inspect') return { objects, rhinoVersion: '9.0' };
        if (args.tool === 'preview') return { data: viewportPixels, headlessRevision };
        if (args.tool === 'revision') return { headlessRevision };
        if (args.tool === 'export') return { readback: { verified: mode !== 'export failed', objects }, files: [file] };
        throw Error(args.tool);
      });
      const resolve = (id: string) => mode === 'unreadable third' && id === 'third' ? ''
        : mode === 'inline budget' ? 'data:image/png;base64,' + 'A'.repeat(3_000_000)
        : 'reference-images/' + id + '.png';
      const runtime = setup(async ref => resolve(ref.id), {
        productProfile: 'chat', conversationScope: 'desktop', getActiveCanvasId: () => canvas,
        prepareCanvasRhinoTurn: (id, prompt, continuation) => prepareBoundRhinoTurn(id, canvas, prompt, continuation),
        additionalTools: getRhinoTools, executeTool: withRhinoTools(executed, canvas),
      });
      const { id: conversationId } = await runtime.newConversation('卡扣');
      localStorage.setItem(`rhino-headless-workspace:${conversationId}:${mode === 'other canvas' ? 'old-canvas' : canvas}`, workspace);
      const original = 'original-user';
      const ids = ['front', 'side', 'third'];
      if (['nine refs', 'ten refs', 'inline budget'].includes(mode)) {
        const count = mode === 'ten refs' ? 10 : 9;
        while (ids.length < count) ids.push('ref-' + (ids.length + 1));
      }
      const attachments = ids.map((id, index) => ({
        id, messageId: original, type: 'image', path: 'C:/fixture/' + id + '.png', createdAt: 10 + index,
      }));
      // Only the storage adapter knows these turns. Legacy receipts predate the viewport revision field.
      h.messages.set(original, { id: original, conversationId, role: 'user', createdAt: 10, status: 'completed',
        content: mode === 'short build request' ? '按图建卡扣' : '用 Rhino 9 按图建模这个卡扣', attachments, toolCalls: [] });
      h.messages.set('interrupted', { id: 'interrupted', conversationId, role: 'assistant', createdAt: 20, status: 'error',
        content: '缺少当前几何版本的原生验收证据。', attachments: [], toolCalls: [{
          id: 'old-build', messageId: 'interrupted', toolName: RHINO_HEADLESS_BUILD_TOOL, status: 'completed',
          argumentsJson: '{"operation":"loft"}', resultJson: JSON.stringify({ committed: true, operation: 'loft', objects: mode === 'different objects' ? objects.slice(0, 2) : objects }), createdAt: 20,
        }] });
      if (mode === 'review only') h.messages.set('limit', { id: 'limit', conversationId, role: 'user', createdAt: 30,
        status: 'completed', content: '只复核刚才的模型，不要导出。', attachments: [], toolCalls: [] });
      if (mode === 'new topic' || mode === 'unbound claim') h.messages.set('topic', { id: 'topic', conversationId, role: 'user', createdAt: 30,
        status: 'completed', content: '另一个话题，起草一封邮件', attachments: [], toolCalls: [] });
      if (mode === 'already exported') h.messages.get('interrupted')!.toolCalls.push({ id: 'old-export', messageId: 'interrupted',
        toolName: 'rhino_headless_export', status: 'completed', argumentsJson: '{}', createdAt: 22,
        resultJson: JSON.stringify({ readback: { verified: true, objects }, files: [file] }) });
      const claim = '没有可核实的文件路径。请查看本条成果附带的 Rhino .3dm。';
      const images = (req: DshTurnRequest) => req.messages.flatMap(m => Array.isArray(m.content)
        ? m.content.filter(p => p.type === 'image_url').map(p => p.image_url.url) : []);
      const refs = attachments.map(a => resolve(a.id));
      h.replies.push(async req => {
        expect(images(req)).toEqual(refs);
        return call('inspect', {}, 'rhino_native_headless_inspect');
      }, call('viewport', {}, view), async req => {
        expect(images(req)).toEqual([...refs, inlinePng(viewportPixels)]);
        return mode === 'early finish' ? call('search', { query: 'rhino' }, 'search_tools') : pass();
      });
      if (mode === 'unbound claim') h.replies.length = 0;
      if (mode === 'early finish') h.replies.push(call('skill', { resourcePath: 'references/acceptance.md' }, RHINO_MODELING_SKILL_RESOURCE_TOOL));
      h.replies.push(call('finish', { summary: claim }, 'finish_task'));
      await runtime.sendMessage('继续', [], undefined, undefined, undefined, 'desktop', conversationId);
      const final = last();
      if (['ten refs', 'unreadable third', 'inline budget', 'other canvas', 'different objects'].includes(mode)) {
        expect(final.status).toBe('error');
        const reason = { 'ten refs': '第 10 张起', 'unreadable third': '第 3 张', 'inline budget': '16 MiB', 'other canvas': '工作区', 'different objects': '对象清单不符' };
        expect(final.content).toContain(reason[mode as keyof typeof reason]);
        expect(h.requests).toHaveLength(0);
        expect(actions.includes('export')).toBe(['ten refs', 'unreadable third', 'inline budget'].includes(mode));
        return;
      }
      if (mode === 'unbound claim') {
        expect(actions).toEqual([]);
        expect(final).toMatchObject({ status: 'error', content: '本轮没有可核实的 3DM 交付文件。' });
        expect(final.toolCalls.find(c => c.toolName === 'finish_task')?.resultJson).toContain('"incomplete":true');
        return;
      }
      if (mode === 'new topic') {
        expect(actions).toEqual([]);
        expect(h.requests[0].tools.some((t: {function: {name: string}}) => t.function.name === 'rhino_native_headless_inspect')).toBe(false);
        return;
      }
      const finish = final.toolCalls.find(c => c.toolName === 'finish_task');
      expect(finish, final.content).toBeDefined();
      expect(JSON.parse(finish!.resultJson!).summary).not.toContain('本条成果附带');
      expect(final.content).not.toContain('本条成果附带');
      const reviewed = mode !== 'early finish';
      const exporting = mode !== 'review only' && mode !== 'already exported';
      expect(actions, final.content).toEqual(['context', 'inspect', 'preview', ...(reviewed ? ['revision'] : []), ...(exporting ? ['export'] : [])]);
      expect(final.toolCalls.some(c => c.toolName === 'rhino_headless_export' && c.resultJson?.includes(file.path)))
        .toBe(exporting && mode !== 'export failed');
      expect(final.status).toBe(reviewed && mode !== 'export failed' ? 'completed' : 'error');
      if (exporting && mode !== 'export failed') expect(final.content).toContain(reviewed ? file.path : '3DM 工作稿');
      expect([...h.messages.values()].find(m => m.content === '继续')?.attachments).toEqual([]);
    });

  it.each(['named mouse', 'optimize again', 'unnamed workpiece', 'review without edit', 'neutral retry', 'review only',
    'empty workpiece', 'replaced workpiece', 'different canvas', 'retain no export', 'independent chat', 'new topic',
    'denied removal', 'lost write receipt', 'saved file only', 'accepted current', 'unbound file request'] as const)(
    'routes literal 继续完善 within its original Home Chat workpiece (%s)', async mode => {
      const canvas = 'mouse-canvas';
      const workspace = '1ea58a27-350d-4552-b018-94e48b0c3ee1';
      const part = nativePart('外壳', bodyPart.id, 'Brep');
      const actions: string[] = [];
      const editsModel = mode === 'named mouse' || mode === 'optimize again' || mode === 'unnamed workpiece' || mode === 'retain no export';
      const filePath = 'C:/fixture/refined-mouse.3dm';
      const transport = h.invoke.getMockImplementation()!;
      h.invoke.mockImplementation((command, args) => {
        if (command !== 'rhino_headless_mcp_call') return transport(command, args);
        expect(args.workspaceId).toBe(workspace);
        actions.push(args.tool);
        const revision = actions.includes('build') ? headlessRevision.replace(/a/g, 'b') : headlessRevision;
        switch (args.tool) {
          case 'context':
          case 'inspect': return { objects: mode === 'empty workpiece' ? [] : mode === 'replaced workpiece' ? [wingPart] : [part], rhinoVersion: '9.0' };
          case 'preview': return { data: actions.includes('build') ? referencePixels : viewportPixels, headlessRevision: revision };
          case 'revision': return { headlessRevision: revision };
          case 'build':
            expect(args.arguments).toMatchObject({ operation: 'move', ids: [part.id] });
            if (mode === 'lost write receipt') throw new Error('Rhino disconnected after dispatch');
            return { committed: true, operation: 'move', objects: [part] };
          case 'export':
            if (['saved file only', 'review without edit', 'denied removal', 'lost write receipt'].includes(mode)) expect(args.arguments).toEqual({ draft: true });
            return { readback: { verified: true, objects: [part] }, files: [{ format: '3dm', path: filePath }] };
          default: throw Error(args.tool);
        }
      });
      const runtime = setup(async ref => 'reference-images/' + ref.id + '.png', {
        productProfile: 'chat', conversationScope: 'desktop', getActiveCanvasId: () => canvas,
        prepareCanvasRhinoTurn: (id, prompt, continuation) => prepareBoundRhinoTurn(id, canvas, prompt, continuation),
        additionalTools: getRhinoTools, executeTool: withRhinoTools(executed, canvas),
      });
      const { id: conversationId } = await runtime.newConversation('原工作件');
      const oldId = mode === 'independent chat' || mode === 'unbound file request' ? 'other-chat' : conversationId;
      localStorage.setItem(`rhino-headless-workspace:${oldId}:${mode === 'different canvas' ? 'other' : canvas}`, workspace);
      h.messages.set('user-build', { id: 'user-build', conversationId: oldId, role: 'user', createdAt: 10, status: 'completed',
        content: mode === 'unnamed workpiece' ? '按图建模' : '调用 Rhino 9 帮我建模这个鼠标' + (mode === 'retain no export' ? '，不要导出。' : ''),
        attachments: [{ id: 'shape', messageId: 'user-build', type: 'image', path: 'C:/fixture/shape.png', createdAt: 10 }], toolCalls: [] });
      h.messages.set('old-model', { id: 'old-model', conversationId: oldId, role: 'assistant', createdAt: 20, status: 'error',
        content: '缺少验收证据。', attachments: [], toolCalls: [{ id: 'body', messageId: 'old-model', toolName: RHINO_HEADLESS_BUILD_TOOL,
          createdAt: 20, status: 'completed', argumentsJson: '{"operation":"loft"}',
          resultJson: JSON.stringify({ committed: true, operation: 'loft', objects: [part] }) }] });
      if (mode === 'saved file only') {
        h.messages.set('prior-file-request', { id: 'prior-file-request', conversationId, role: 'user', createdAt: 30,
          status: 'completed', content: '给我模型文件啊', attachments: [], toolCalls: [] });
        h.messages.set('prior-missed-file', { id: 'prior-missed-file', conversationId, role: 'assistant', createdAt: 40,
          status: 'error', content: '没有可确认交付的文件', attachments: [], toolCalls: [] });
      }
      if (mode === 'neutral retry' || mode === 'review only' || mode === 'new topic') {
        h.messages.set('follow-up', { id: 'follow-up', conversationId, role: 'user', createdAt: 30, status: 'completed',
          content: mode === 'neutral retry' ? '继续完善' : mode === 'review only' ? '只复核刚才的模型，不要导出。' : '帮我润色邮件',
          attachments: [], toolCalls: [] });
        // A desktop file from the old client cannot fulfill the requested native geometry edit.
        if (mode === 'neutral retry') h.messages.set('misrouted', { id: 'misrouted', conversationId, role: 'assistant', createdAt: 40,
          status: 'completed', content: '桌面另存好了。', attachments: [], toolCalls: [{ id: 'external', messageId: 'misrouted',
            toolName: 'local_project', status: 'completed', createdAt: 40, argumentsJson: '{}', resultJson: '{"path":"Desktop/other.3dm"}' }] });
      }
      const separate = mode === 'independent chat' || mode === 'new topic' || mode === 'unbound file request';
      const write = call('edit', { operation: 'move', ids: [part.id], x: 1, y: 0, z: 0 }, RHINO_HEADLESS_BUILD_TOOL);
      if (separate) h.replies.push(text('请说明要完善的内容。'));
      else if (mode === 'denied removal') h.replies.push(call('inspect', {}, 'rhino_native_headless_inspect'),
        call('capture', {}, view), improve(), call('remove', { operation: 'remove', ids: [part.id] }, RHINO_HEADLESS_BUILD_TOOL));
      else if (mode === 'lost write receipt') h.replies.push(call('capture', {}, view), improve(), write);
      else if (mode === 'review only') h.replies.push(write);
      else {
        h.replies.push(call('inspect', {}, 'rhino_native_headless_inspect'), call('capture', {}, view));
        if (editsModel) h.replies.push(improve(), write, call('recapture', {}, view));
        h.replies.push(pass());
      }
      h.replies.push(call('finish', { summary: '请查看本条成果附带的 Rhino .3dm。' }, 'finish_task'));
      await runtime.sendMessage(mode === 'accepted current' ? '\u8fd9\u4e2a\u7a0b\u5ea6\u53ef\u4ee5\u4e86\uff0c\u76f4\u63a5\u63d0\u4ea4\u5f53\u524d\u7ed3\u679c' : mode === 'saved file only' || mode === 'unbound file request' ? '给我模型文件啊'
        : mode === 'neutral retry' || mode === 'review only' ? '继续' : mode === 'optimize again' ? '继续优化' : '继续完善',
        [], undefined, undefined, undefined, 'desktop', conversationId);
      const final = last();
      if (mode === 'accepted current') {
        expect(h.requests).toHaveLength(0);
        expect(actions).toEqual(['context','export']);
        expect(final.status).toBe('completed');
        const exported=final.toolCalls.find(c=>c.toolName==='rhino_headless_export');
        expect(JSON.parse(exported!.resultJson!)).toMatchObject({acceptedByUser:true,readback:{verified:true}});
      } else if (mode === 'saved file only') {
        expect(h.requests).toHaveLength(0);
        expect(actions).toEqual(['context', 'export']);
        expect(final.status).toBe('completed');
        expect(final.toolCalls).toContainEqual(expect.objectContaining({ toolName: 'rhino_headless_export',
          status: 'completed', resultJson: expect.stringContaining(filePath) }));
      } else if (mode === 'lost write receipt') {
        expect(actions).toEqual(['context', 'preview', 'revision', 'build', 'export']);
        expect(final.content).toContain('无法确认');
        expect(final.content).toContain('3DM 工作稿');
        expect(final.status).toBe('error');
      } else if (mode === 'denied removal') {
        expect(actions).toEqual(['context', 'inspect', 'preview', 'revision', 'export']);
        expect(final.content).toContain('此操作未执行');
        expect(final.content).toContain('3DM 工作稿');
        expect(final.status).toBe('error');
        const rejected = final.toolCalls.find(c => c.toolName === RHINO_HEADLESS_BUILD_TOOL);
        expect(JSON.parse(rejected!.resultJson!)).toMatchObject({ dispatched: false, documentChanged: false, reason: 'removal_not_authorized' });
      } else if (separate) {
        expect(actions).toEqual([]);
        expect(h.requests[0].tools.some((t: {function: {name: string}}) => t.function.name === RHINO_HEADLESS_BUILD_TOOL)).toBe(false);
      } else if (mode === 'empty workpiece' || mode === 'replaced workpiece' || mode === 'different canvas') {
        expect(h.requests).toHaveLength(0);
        expect(final.status).toBe('error');
        expect(actions).toEqual(mode === 'different canvas' ? [] : ['context']);
      } else {
        expect(actions[0], final.content).toBe('context');
        const tools = h.requests.flatMap(r => r.tools.map((t: {function: {name: string}}) => t.function.name));
        expect(tools).toContain(RHINO_HEADLESS_BUILD_TOOL);
        expect(tools).not.toContain('local_project');
        expect(tools).not.toContain('desktop_control');
        if (editsModel) {
          const exportActions = mode === 'retain no export' ? [] : ['export'];
          expect(actions, final.content).toEqual(['context', 'inspect', 'preview', 'revision', 'build', 'preview', 'revision', ...exportActions]);
          expect(final.status).toBe('completed');
          expect(final.content.includes(filePath)).toBe(exportActions.length > 0);
        } else {
          expect(actions).not.toContain('build');
          expect(actions.includes('export')).toBe(mode === 'review without edit');
          expect(final.status).toBe('error');
          expect(final.content).toMatch(mode === 'review only' ? /复评|复核/ : /几何修改/);
        }
      }
    });

  it.each(['edit', 'unverified edit', 'review only'] as const)('resumes a bound open Rhino document in Home Chat (%s)', async mode => {
    const prepare = vi.fn(async () => ({ context: '{"documentId":12}', documentName: 'Mouse.3dm', release: vi.fn() }));
    const runtime = setup(undefined, { productProfile: 'chat', conversationScope: 'desktop', prepareCanvasRhinoTurn: prepare });
    const { id: conversationId } = await runtime.newConversation('鼠标');
    h.messages.set('start', { id: 'start', conversationId, role: 'user', content: '在当前 Rhino 文档建模这个鼠标',
      createdAt: 10, status: 'completed', attachments: [], toolCalls: [] });
    if (mode === 'review only') h.messages.set('limit', { id: 'limit', conversationId, role: 'user',
      content: '只复核刚才的模型，不要导出。', createdAt: 20, status: 'completed', attachments: [], toolCalls: [] });
    executed.mockResolvedValue(writeReceipt);
    if (mode !== 'unverified edit') h.replies.push(call('edit', { script: 'refine_existing_body()' }, python));
    h.replies.push(call('finish', { summary: '已完善。' }, 'finish_task'));
    await runtime.sendMessage(mode === 'review only' ? '继续' : '继续完善', [], undefined, undefined, undefined, 'desktop', conversationId);
    expect(prepare).toHaveBeenCalledWith(conversationId, expect.any(String), expect.objectContaining({ useExistingWorkspace: true }));
    expect(executed).toHaveBeenCalledTimes(mode === 'edit' ? 1 : 0);
    expect(last().status, last().content).toBe(mode === 'edit' ? 'completed' : 'error');
  });

  const ollamaVision = import.meta.env.VITE_RHINO_TEST_OLLAMA_VISION === '1';

  it.each([
    ['desktop', 'complete', false],
    ['rhino', 'complete', false],
    ['desktop', 'needs_improvement', false],
    ['desktop', 'needs_improvement', true],
  ] as const)('reviews a saved headless model from %s against three references (%s, finish=%s)', async (source, verdict, finishTask) => {
    const canvas = 'plate-review';
    const workspace = '1ea58a27-350d-4552-b018-94e48b0c3ee1';
    const part = nativePart('buckle', bodyPart.id, 'Brep');
    const nativeTools: string[] = [];
    const transport = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation((command, args) => {
      if (command !== 'rhino_headless_mcp_call') return transport(command, args);
      expect(args.workspaceId).toBe(workspace);
      nativeTools.push(args.tool);
      if (args.tool === 'context' || args.tool === 'inspect') return Promise.resolve({ objects: [part], rhinoVersion: '9.0' });
      if (args.tool === 'preview') return Promise.resolve({ data: viewportPixels, headlessRevision });
      if (args.tool === 'revision') return Promise.resolve({ headlessRevision });
      throw new Error('Unexpected native operation ' + args.tool);
    });
    const prepare = (id: string, prompt: string) => prepareBoundRhinoTurn(id, canvas, prompt);
    const runtime = setup(async ref => 'reference-images/' + ref.id + '.png', {
      conversationScope: 'desktop', getActiveCanvasId: () => canvas, additionalTools: getRhinoTools,
      prepareCanvasRhinoTurn: (id, prompt, continuation) => prepareBoundRhinoTurn(id, canvas, prompt, continuation),
      executeTool: withRhinoTools(executed, canvas),
    });
    const conversation = await runtime.newConversation('搭扣外形复查');
    localStorage.setItem(`rhino-headless-workspace:${conversation.id}:${canvas}`, workspace);
    const refs = ['front', 'side', 'back'].map(id => ({ id, type: 'image' as const, path: 'C:/fixture/' + id + '.png' }));
    h.replies.push(
      call('inspect', {}, 'rhino_native_headless_inspect'),
      call('viewport', {}, view),
      async request => {
        const images = request.messages.flatMap(m => Array.isArray(m.content)
          ? m.content.filter(part => part.type === 'image_url').map(part => part.image_url.url) : []);
        expect(images).toEqual([...refs.map(r => 'reference-images/' + r.id + '.png'), inlinePng(viewportPixels)]);
        return verdict === 'complete' ? pass() : call('compare', {
          status: verdict, issues: ['俯视参考图多出两个孔。'], correctionPlan: '如需调整，可补充两孔。', blockedReason: '',
        }, DSH_RHINO_VISUAL_REVIEW_TOOL);
      },
      finishTask ? call('finish', { summary: '所有孔位均一致。' }, 'finish_task') : text('已对照三个角度复核搭扣外形。'),
    );
    await runtime.sendMessage('用 Rhino 9 对照这三张图，检查搭扣外形。', refs, undefined, undefined, undefined, source, conversation.id, undefined, source === 'rhino' ? prepare : undefined);
    expect(nativeTools, last()?.content).toEqual(['context', 'inspect', 'preview', 'revision']);
    expect(last().status, last().content).toBe('completed');
    expect(last().toolCalls).toContainEqual(expect.objectContaining({ toolName: quality, status: 'completed' }));
    if (verdict === 'needs_improvement') {
      expect(last().content).toContain('俯视参考图多出两个孔');
      expect(last().content).not.toContain('所有孔位均一致');
    }
  });

  it.each(['complete', 'needs_improvement'] as const)('reopens the same Rhino 9 workspace for the exact recovery and exports after a %s review', async verdict => {
    const canvas = 'zipper-canvas';
    const prompt = '调用rhino9帮我建模这个拉链';
    const recovery = '继续刚才未完成的拉链模型，复评并导出 .3dm';
    const remote = 'https://example.test/original-zipper.png';
    const referenceKey = 'reference-images/zipper-original.png';
    const part = nativePart('zipper fixture', bodyPart.id, 'Brep');
    const file = { id: 'exported', name: '拉链.3dm', path: 'C:/fixture/exported.3dm', format: '3dm', previewPath: 'C:/fixture/exported.png' };
    const kernelCalls = vi.fn();
    let savedObjects: typeof part[] = [];
    let captures = 0;
    const transport = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation((command, args) => {
      if (command !== 'rhino_headless_mcp_call') return transport(command, args);
      kernelCalls(args);
      switch (args.tool) {
        case 'context': return Promise.resolve({ rhinoVersion: '9.0', objects: savedObjects });
        case 'build':
          savedObjects = [part];
          return Promise.resolve({ committed: true, operation: 'box', objects: savedObjects });
        case 'preview': return Promise.resolve({ data: captures++ === 0 ? viewportPixels : referencePixels, headlessRevision });
        case 'revision': return Promise.resolve({ headlessRevision });
        case 'export': return Promise.resolve({ readback: { verified: true, objects: savedObjects }, files: [file] });
        default: throw new Error(`Unexpected native action: ${args.tool}`);
      }
    });
    const prepareImage = vi.fn(async (command: string) => {
      if (command === 'cache_web_image') return 'C:/fixture/cached.png';
      if (command === 'prepare_chat_vision_image') return { path: 'C:/fixture/prepared.png', byteLength: 400_000 };
      if (command === 'upload_wallet_reference_images') return [referenceKey];
      throw Error(command);
    });
    const createVisionAttachmentResolver = vi.fn((options?: { prepareRemoteReferences?: boolean }) =>
      createChatVisionAttachmentResolver({ ...options, invokeCommand: prepareImage }));
    const prepareCanvasRhinoTurn = vi.fn((id, text, continuation) => prepareBoundRhinoTurn(id, canvas, text, continuation));
    const options = {
      conversationScope: 'desktop' as const,
      getActiveCanvasId: () => canvas,
      prepareCanvasRhinoTurn,
      createVisionAttachmentResolver,
      additionalTools: getRhinoTools,
      executeTool: withRhinoTools(executed, canvas),
    };

    h.replies.push(call('original-build', { operation: 'box', name: part.name }, RHINO_HEADLESS_BUILD_TOOL), Error('TLS fixture interruption'));
    const original = setup(undefined, options);
    await original.sendMessage(prompt, [{ id: 'original-zipper', type: 'image', path: remote }]);
    const conversationId = last().conversationId;
    expect(last().status).toBe('error');
    expect(savedObjects).toEqual([part]);
    // The previous recovery was sent by the old client and fell through to generic tools.
    h.messages.set('prior-recovery', { id: 'prior-recovery', conversationId, role: 'user', content: recovery,
      createdAt: last().createdAt + 1, status: 'completed', attachments: [], toolCalls: [] });

    const imagesSeen = (request: DshTurnRequest) => request.messages.flatMap(message => Array.isArray(message.content)
      ? message.content.filter(part => part.type === 'image_url').map(part => part.image_url.url) : []);
    h.replies.push(
      async request => {
        expect(imagesSeen(request)).toEqual([referenceKey]);
        return call('first-viewport', {}, view);
      },
      async request => {
        expect(imagesSeen(request)).toEqual([referenceKey, inlinePng(viewportPixels)]);
        expect(request.tools).toContainEqual(dshRhinoVisualReviewTool);
        return call('invalid-review', { status: 'complete', issues: ['拉片孔尚待修正'], correctionPlan: '', blockedReason: '' }, DSH_RHINO_VISUAL_REVIEW_TOOL);
      },
      call('replacement-viewport', {}, view),
      async request => {
        const images = imagesSeen(request);
        expect(images.filter(url => url === referenceKey)).toHaveLength(1);
        expect(images[images.length - 1]).toBe(inlinePng(referencePixels));
        return verdict === 'complete' ? pass() : improve();
      },
      call('finish', { summary: '已复评现有工作件。' }, 'finish_task'),
    );
    await original.sendMessage(recovery, [], undefined, undefined, undefined, 'desktop', conversationId);
    expect(prepareCanvasRhinoTurn).toHaveBeenLastCalledWith(conversationId, recovery, { requestedMajor: 9, useExistingWorkspace: true });
    const invocations = kernelCalls.mock.calls.map(([args]) => args);
    expect(invocations.map(args => args.tool), last().content)
      .toEqual(['context', 'build', 'export', 'context', 'preview', 'preview', 'revision', 'export']);
    expect(invocations.every(args => args.conversationId === conversationId && args.workspaceId === invocations[0].workspaceId)).toBe(true);
    expect(invocations[3].requestedMajor).toBe(9);
    expect(createVisionAttachmentResolver.mock.calls).toEqual([[{ prepareRemoteReferences: true }], [{ prepareRemoteReferences: true }]]);
    expect(prepareImage.mock.calls.filter(([command]) => command === 'cache_web_image')).toHaveLength(2);
    expect(last()).toMatchObject({ status: verdict === 'complete' ? 'completed' : 'error', conversationId });
    if (verdict === 'needs_improvement') expect(last().content).toContain('3DM 工作稿');
    const resumedCalls = last().toolCalls;
    expect(resumedCalls).toContainEqual(expect.objectContaining({ toolName: view, resultJson: expect.stringContaining('"viewportImageCount":1') }));
    expect(resumedCalls).toContainEqual(expect.objectContaining({ toolName: quality, resultJson: expect.stringContaining(`${last().id}:rhino-workspace`) }));
    expect(resumedCalls).toContainEqual(expect.objectContaining({ toolName: 'rhino_headless_export', resultJson: expect.stringContaining(file.previewPath) }));
    expect([...h.messages.values()].filter(message => message.content === prompt).flatMap(message => message.attachments).map(image => image.path)).toEqual([remote]);
  });

  describe.each([
    { localInference: false, uploaded: false },
    { localInference: false, uploaded: true },
    { localInference: true, uploaded: false },
  ])('scoped viewport review %j', ({ localInference, uploaded }) => {
    it.skipIf(localInference && !ollamaVision)('binds the actual images and completes after the model review', async () => {
      const referenceUrl = uploaded ? 'reference-images/zipper-fixture.png' : inlinePng(referencePixels);
      const imageUrls = (messages: Array<Record<string, any>>) => messages.flatMap(message =>
        Array.isArray(message.content) ? message.content.filter(part => part.type === 'image_url').map(part => part.image_url.url) : []);
      executed.mockImplementation(async name => name === python ? writeReceipt : {
        ...shot, transientRhinoImages: [{ mimeType: 'image/png', data: viewportPixels }],
      });
      h.replies.push(
        call('initial', { script: 'build_fixture_housing()' }, python),
        call('viewport', {}, view),
        async request => {
          expect(imageUrls(request.messages)).toEqual([referenceUrl, inlinePng(viewportPixels)]);
          expect(request.tools).toContainEqual(dshRhinoVisualReviewTool);
          let assessment = { status: 'complete', issues: [] as string[], correctionPlan: '', blockedReason: '' };
          if (localInference) {
            const format = { type: 'object', additionalProperties: false, properties: {
              ...dshRhinoVisualReviewTool.function.parameters.properties,
              referenceMarker: { type: 'string', enum: ['red circle', 'blue square', 'no marker'] },
              viewportMarker: { type: 'string', enum: ['red circle', 'blue square', 'no marker'] },
            }, required: ['status', 'issues', 'correctionPlan', 'blockedReason', 'referenceMarker', 'viewportMarker'] };
            const sentImages = imageUrls(request.messages).map(url => url.split(',')[1]);
            const response = await localModelFetch('http://127.0.0.1:11437/api/chat', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(90_000),
              body: JSON.stringify({ model: 'qwen2.5vl:3b', stream: false, format, options: { temperature: 0 },
                messages: [{ role: 'user', images: sentImages, content: 'First image is the original reference, second is the Rhino viewport. Identify the colored marker shape in each image. Assess only whether the same colored marker shape is present in each image and on the same square body. Choose complete if both match, needs_improvement if a shape or color is missing or different, and blocked only when pixels are unreadable. Background, lighting and exact pixel positions are out of scope. When complete, issues must be [] and both correctionPlan and blockedReason must be empty strings, spelled "" without the word none.' }],
              }),
            });
            if (!response.ok) throw new Error(`Local vision model returned HTTP ${response.status}: ${await response.text()}`);
            const { message } = await response.json();
            const { referenceMarker, viewportMarker, ...visualConclusion } = JSON.parse(message.content);
            expect({ referenceMarker, viewportMarker }, message.content).toEqual({ referenceMarker: 'red circle', viewportMarker: 'red circle' });
            expect(visualConclusion.status).toBe('complete');
            assessment = visualConclusion;
          }
          return call('assessment', assessment, DSH_RHINO_VISUAL_REVIEW_TOOL);
        },
        text('已完成参考图外观复查。'),
      );
      await setup(async () => referenceUrl).sendMessage('根据参考图建模并核对外观。', [reference], undefined, undefined, undefined, 'rhino');
      expect(h.requests, last()?.content).toHaveLength(4);
      expect(executed.mock.calls.map(([name]) => name)).toEqual([python, view]);
      const result = last();
      expect(result.status).toBe('completed');
      expect(result.content).toBe('已完成参考图外观复查。');
      const [written, captured, review] = result.toolCalls;
      expect(JSON.parse(captured.resultJson!)).toMatchObject({ source: 'rhino', documentId: 12, viewportImageCount: 1 });
      expect(captured.resultJson).not.toContain(viewportPixels);
      expect(review.toolName).toBe(quality);
      expect(JSON.parse(review.resultJson!)).toMatchObject({ status: 'complete', reviewedWriteId: written.id });
      expect(h.invoke).toHaveBeenCalledWith('chat_upsert_tool_call', { call: expect.objectContaining({
        id: review.id, toolName: quality, status: 'completed', resultJson: review.resultJson,
      }) });
    }, 110_000);
  });
  it('rejects a viewport and a matching claim from the same model response', async () => {
    const wrong = call('same-round-review', { status: 'complete', issues: [], correctionPlan: '', blockedReason: '' }, DSH_RHINO_VISUAL_REVIEW_TOOL);
    h.replies.push(
      call('build', { script: 'build_fixture_housing()' }, python),
      { content: '', toolCalls: [...call('viewport', {}, view).toolCalls, ...wrong.toolCalls] },
      text('The model matches the reference.'),
    );
    executed.mockImplementation(async name => name === python ? writeReceipt : {
      ...shot, transientRhinoImages: [{ mimeType: 'image/png', data: viewportPixels }],
    });
    await setup(async () => inlinePng(referencePixels)).sendMessage('根据参考图建模', [reference], undefined, undefined, undefined, 'rhino');
    expect(executed.mock.calls.map(([name]) => name)).toEqual([python, view]);
    expect(JSON.stringify(h.requests[1].messages)).not.toContain(viewportPixels);
    expect(JSON.stringify(h.requests[2].messages)).toContain(viewportPixels);
    const assistant = last();
    const rejected = assistant.toolCalls.find(c => c.toolName === DSH_RHINO_VISUAL_REVIEW_TOOL);
    expect(rejected?.status).toBe('error');
    expect(JSON.parse(rejected!.resultJson!)).toMatchObject({ kind: 'dsh_rhino_guard', dispatched: false });
    expect(assistant.toolCalls.some(c => c.toolName === quality)).toBe(false);
    expect(assistant.status).toBe('error');
    expect(assistant.content).not.toContain('The model matches the reference.');
  });

 it('checks both integral housing joints and openings for separate inset parts', async () => {
  h.replies.push(
   call('initial-shell', { script: 'build_housing_button_and_rib()' }, python), call('first-view', {}, view),
   call('review-mounting', {
    status: 'needs_improvement', issues: ['按钮下方壳体缺少贯穿孔', '一体加强筋仍是与壳体重叠的独立实体'],
    correctionPlan: '合并壳体和加强筋，保留独立按钮，对壳体做局部布尔差并检查截面', blockedReason: '',
   }, DSH_RHINO_VISUAL_REVIEW_TOOL),
   call('correct-shell', { script: 'unite_rib_and_cut_button_opening()' }, python), call('new-view', {}, view),
   pass(), text('已复查装配关系。'),
  );
  executed.mockImplementation(async name => name === python ? writeReceipt : shot);
  await setup(async () => inlinePng(referencePixels)).sendMessage('根据参考图建模，加强筋和外壳一体，机械按键是嵌入件并需要贯穿孔。', [reference], undefined, undefined, undefined, 'rhino');
  expect(JSON.stringify(h.requests[0].messages)).toContain('plan separate parts, mating interfaces, wall thickness and clearance together');
  expect(JSON.stringify(h.requests[0].messages)).toContain('measure their fit in the bound document');
  expect(JSON.stringify(h.requests[3].messages)).toContain('按钮下方壳体缺少贯穿孔');
  expect(JSON.stringify(h.requests[3].messages)).toContain('一体加强筋仍是与壳体重叠的独立实体');
  expect(JSON.stringify(h.requests[3].messages)).toContain('合并壳体和加强筋，保留独立按钮，对壳体做局部布尔差并检查截面');
  expect(executed.mock.calls.map(([name]) => name)).toEqual([python, view, python, view]);
  expect(last().status).toBe('completed');
 });
 it.each([true, false])('builds both zipper components and exports only after assembly review (%s)', async reviewed => {
  const build = RHINO_HEADLESS_BUILD_TOOL;
  const exportModel = vi.fn(async () => ({
    readback: { verified: true },
    files: [{ format: '3dm', path: 'C:/fixture/zipper.3dm' }],
  }));
  const runtime = setup(async () => inlinePng(referencePixels), {
    prepareCanvasRhinoTurn: async () => ({
      context: '{}', documentName: '后台 Rhino 9', exportModel, release: vi.fn(),
    }),
    additionalTools: (id, source) => {
      if (source !== 'rhino') return [];
      const headless: RhinoNativeTool = { name: build, description: 'Build a part', readOnly: false,
        destructive: false, workflowPhase: 'build',
        inputSchema: { type: 'object', properties: { operation: { type: 'string' }, name: { type: 'string' } } } };
      registerRhinoNativeTools(id, [headless]);
      return [...rhinoToolDefinitions, { type: 'function',
        function: { name: build, description: headless.description, parameters: headless.inputSchema },
      }];
    },
  });
  const tape = nativePart('布带', 'b7b99998-46ac-4fc5-881f-b80da3ffdf09', 'Brep');
  const slider = nativePart('拉头', 'f882a9a3-12e0-4a2a-a80a-cf5834596283', 'Brep');
  executed.mockResolvedValueOnce({ committed: true, operation: 'box', objects: [tape] })
    .mockResolvedValueOnce({ committed: true, operation: 'box', objects: [tape, slider] });
  h.replies.push(call('tape', { operation: 'box', name: tape.name }, build),
    call('slider', { operation: 'box', name: slider.name }, build));
  if (reviewed) {
    executed.mockResolvedValueOnce(shot);
    h.replies.push(call('assembly-view', {}, view), pass());
  }
  h.replies.push(text('已完成拉链。'));
  await runtime.sendMessage('调用rhino9帮我建模这个拉链', [reference]);
  expect(executed.mock.calls.map(([name]) => name)).toEqual(reviewed ? [build, build, view] : [build, build]);
  expect(last().status, last().content).toBe(reviewed ? 'completed' : 'error');
  expect(exportModel).toHaveBeenCalledExactlyOnceWith(reviewed ? undefined : 'draft');
 });
 it('binds the coarse review and the fresh post-refinement review to different verified write receipts', async () => {
  const coarsePixels = 'iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAABBklEQVR4nO3RsQmAMAAAwYzhovaOLAjWWUELCfgHP8DDjfO6tbCx/CAeAADtAABoBwBAOwAA2gEA0A4AgHYvALb90MMAAGgHAEA7AADaAQDQDgCAdgAAtAMAoB0AAO0AAGgHAEA7AADaAQDQDgCAdgAAtAMAoB0AAO0AAGgHAEA7AADaAQDQDgCAdgAAtAMAoB0AAO0AAGgHAEA7AADaAQDQDgCAdgAAtAMAoB0AAO0AAGgHAEA7AADaAQDQDgCAdgAAtAMAoB0AAO0AAGgHAEA7AADaAQDQDgCAdgAAtAMAoB0AAO0AAGgH4I8A+iIAANoBANAOAIB2AAC0AwCgHQAA7QAsbgI6fBXRz6JLwQAAAABJRU5ErkJggg==';
  const oldView = { ...shot, transientRhinoImages: [{ mimeType: 'image/png', data: coarsePixels }] };
  const newView = { ...shot, transientRhinoImages: [{ mimeType: 'image/png', data: viewportPixels }] };
  const coarse = { ...beforeWrite, objectCount: 1, objects: [{ ...bodyPart, fingerprint: 'coarse', isValid: true, isSolid: true, isSubD: true, solidOrientation: 'Outward' }] };
  const refined = { ...coarse, objects: [{ ...coarse.objects[0], fingerprint: 'refined' }] };
  const refinedReceipt = { ...writeReceipt, geometryVerification: compareDocumentGeometrySnapshots(coarse, refined, true) };
  let views = 0;
  executed.mockImplementation(async name => {
   if (name === python) return views === 0 ? writeReceipt : refinedReceipt;
   return ++views === 1 ? oldView : newView;
  });
  h.replies.push(
   call('initial', { script: 'build()' }, python),
   call('first-view', {}, view),
   call('defects', { status: 'needs_improvement', issues: ['握把与外壳过渡太直'],
    correctionPlan: '更换控制截面和导轨，重做过渡面。', blockedReason: '' }, DSH_RHINO_VISUAL_REVIEW_TOOL),
   call('refine', { script: 'correct_transition()' }, python),
   call('second-view', {}, view),
   call('pass', { status: 'complete', issues: [], correctionPlan: '', blockedReason: '' }, DSH_RHINO_VISUAL_REVIEW_TOOL),
   text('已完善过渡。'),
  );

  await setup(async () => inlinePng(referencePixels)).sendMessage('根据参考图帮我建模', [reference], undefined, undefined, undefined, 'rhino');

  expect(executed.mock.calls.map(([name]) => name)).toEqual([python, view, python, view]);
  expect(h.requests).toHaveLength(7);
  expect(JSON.stringify(h.requests[2].messages)).toContain('Read-only observation from the bound local Rhino viewport');
  expect(JSON.stringify(h.requests[2].messages.at(-1))).toContain(coarsePixels);
  expect(JSON.stringify(h.requests[2].messages)).not.toContain(viewportPixels);
  const latestMessages = h.requests[5].messages;
  expect(JSON.stringify(latestMessages)).toContain(referencePixels);
  expect(JSON.stringify(latestMessages.at(-1))).toContain(viewportPixels);
  const assistant = last();
  const writes = assistant.toolCalls.filter(c => c.toolName === python && c.status === 'completed');
  const reviews = assistant.toolCalls.filter(c => c.toolName === quality && c.status === 'completed');
  expect(writes).toHaveLength(2);
  expect(JSON.parse(writes[1].resultJson!).geometryVerification).toMatchObject({ status: 'passed', addedCount: 0, changedCount: 1 });
  expect(reviews.map(c => JSON.parse(c.resultJson!))).toMatchObject([
   { status: 'needs_improvement', reviewedWriteId: writes[0].id },
   { status: 'complete', reviewedWriteId: writes[1].id },
  ]);
  expect(assistant.content).toBe('已完善过渡。');
  expect(assistant.status).toBe('completed');
 });
 it('keeps user-visible stage conclusions if a later Rhino review request fails', async () => {
  h.replies.push(
   { ...call('initial', { script: 'build()' }, python), content: 'Initial analysis: the main body follows the reference silhouette; checking the surface transition now.' },
   { ...call('first-view', {}, view), content: 'Stage conclusion: the grip transition still needs a targeted correction.' },
   new Error('HTTP 500 during Rhino quality review'),
   new Error('HTTP 500 during Rhino quality review'),
  );
  executed.mockImplementation(async (name: string) => name === python ? writeReceipt : shot);
  await send();
  expect(last().status).toBe('error');
  expect(last().content).toContain('Initial analysis: the main body follows the reference silhouette');
  expect(last().content).toContain('Stage conclusion: the grip transition still needs a targeted correction.');
  expect(last().content).toContain('HTTP 500 during Rhino quality review');
  expect(last().content).toContain('\u5df2\u6267\u884c\u7684\u5de5\u5177\u6b65\u9aa4\u5df2\u4fdd\u7559');
 });
 it('rechecks a false tool-unavailable blocker because write tools are restored on the next turn',async()=>{
  h.replies.push(
   call('initial',{script:'build()'},python),call('first-view',{},view),
   call('false-blocked',{status:'blocked',issues:['侧面转折仍接近平面'],correctionPlan:'',blockedReason:'No Rhino document read, Python geometry write, or viewport tools are available in this review.'},DSH_RHINO_VISUAL_REVIEW_TOOL),
   call('recheck-current-view', {}, view), improve('reassessed'),call('targeted-refinement',{script:'replace_side_profile_and_transition()'},python),
   call('refined-view',{},view),pass(),text('已完成定向完善。'),
  );
  executed.mockImplementation(async name => name === python ? writeReceipt : shot);
  await send();
  expect(JSON.stringify(h.requests[3].messages)).toContain('当前会话仍有已绑定的建模工具');
  expect(executed.mock.calls.map(([name]) => name)).toEqual([python, view, view, python, view]);
  expect(last().status).toBe('completed');
  expect(last().content).toBe('已完成定向完善。');
 });
 it('rechecks a Chinese read-only blocker on a later geometry revision even after an earlier recheck', async () => {
  const blocked = (id: string, blockedReason: string) => call(id, {
   status: 'blocked', issues: ['刀座过渡和尾部截面还需要重建'], correctionPlan: '', blockedReason,
  }, DSH_RHINO_VISUAL_REVIEW_TOOL);
  h.replies.push(
   call('initial', { script: 'build()' }, python), call('initial-view', {}, view),
   blocked('first-blocker', 'No Rhino geometry write tools are available.'), call('initial-view-recheck', {}, view), improve('first-review'),
   call('refine-transition', { script: 'refit_transition()' }, python), call('transition-view', {}, view),
   blocked('later-blocker', '本轮实际可调用的接口只有读取与检查，缺少几何写入工具，无法继续完成局部截面重建。'),
   call('transition-view-recheck', {}, view), improve('later-review'), call('refine-tail', { script: 'refit_tail_section()' }, python),
   call('tail-view', {}, view), pass(), text('已完成刀座过渡和尾部截面。'),
  );
  executed.mockImplementation(async name => name === python ? writeReceipt : shot);
  await send();
  expect(executed.mock.calls.map(([name]) => name)).toEqual([python, view, view, python, view, view, python, view]);
  const writes = last().toolCalls.filter(tool => tool.toolName === python && tool.status === 'completed');
  const rechecks = last().toolCalls.filter(tool => tool.toolName === DSH_RHINO_VISUAL_REVIEW_TOOL && tool.status === 'error');
  expect(rechecks.map(tool => JSON.parse(tool.resultJson!).reviewAvailabilityRecheck)).toEqual(writes.slice(0, 2).map(tool => tool.id));
  expect(last().status, last().content).toBe('completed');
  expect(last().content).toBe('已完成刀座过渡和尾部截面。');
 });
 it('rejects a pass with unfinished issues and does not dispatch writes smuggled into the read-only review',async()=>{
  h.replies.push(call('initial',{script:'build()'},python),call('first-view',{},view),
   call('not-a-pass',{status:'complete',issues:['轮廓不够准确'],correctionPlan:'',blockedReason:''},DSH_RHINO_VISUAL_REVIEW_TOOL),
   call('second-view', {}, view),
   {content:'绕过检查',toolCalls:[...improve().toolCalls,...call('extra',{script:'unauthorized()'},python).toolCalls]},
   text('Stopped.'));
  executed.mockImplementation(async(name:string)=>name===python?writeReceipt:shot);
  await send();
  expect(executed.mock.calls.map(([name])=>name)).toEqual([python,view,view]);
  expect(last().status).toBe('error');
  expect(last().content).toContain('未能返回有效的结构化验收');
 });
 it('stops with a concrete blocker and preserves the written geometry',async()=>{
  h.replies.push(call('initial',{script:'build()'},python),call('first-view',{},view),
   call('blocked',{status:'blocked',issues:['关键开口的方向无法判断'],correctionPlan:'',blockedReason:'缺少用户明确要求还原的背面开口参考'},DSH_RHINO_VISUAL_REVIEW_TOOL), text('Stopped.'));
  executed.mockImplementation(async(name:string)=>name===python?writeReceipt:shot);
  await send();
  expect(executed.mock.calls.map(([name])=>name)).toEqual([python,view]);
  expect(last().status).toBe('error');
  expect(last().content).toContain('缺少用户明确要求还原的背面开口参考');
 });
 it('never approves an unchanged model after a repeated script receipt',async()=>{
  h.replies.push(call('initial',{script:'build()'},python),call('first-view',{},view),improve(),
   call('refine',{script:'build()'},python),text('已经改好了'),text('无法改善该接缝。'));
  executed.mockImplementation(async(name:string)=>name===python?writeReceipt:shot);
  await send();
  expect(executed.mock.calls.map(([name])=>name)).toEqual([python,view]);
  expect(last().status).toBe('error');
  expect(last().content).toContain('没有取得新的有效几何修改');
 });
 it('ends a premature text response with the outstanding visual issue without another provider round', async () => {
  const premature = '外观已经通过验收。';
  h.replies.push(
   call('build', { script: 'build()' }, python), call('current-view', {}, view),
   call('needs-fix', { status: 'needs_improvement', issues: ['握把过渡太直'],
    correctionPlan: '重新拟合握把导轨。', blockedReason: '' }, DSH_RHINO_VISUAL_REVIEW_TOOL),
   text(premature),
  );
  executed.mockImplementation(async name => name === python ? writeReceipt : {
   ...shot, transientRhinoImages: [{ mimeType: 'image/png', data: viewportPixels }],
  });
  await setup(async () => inlinePng(referencePixels)).sendMessage('根据参考图建模', [reference], undefined, undefined, undefined, 'rhino');
  expect(h.requests).toHaveLength(4);
  expect(executed.mock.calls.map(([name]) => name)).toEqual([python, view]);
  const result = last();
  expect(result.status).toBe('error');
  expect(result.content).not.toContain(premature);
  expect(result.content).toContain('尚未通过参考图外观验收');
  expect(result.toolCalls.find(c => c.toolName === quality)?.resultJson).toContain('握把过渡太直');
 });
 it('does not write after cancellation while a bound viewport review is being persisted', async () => {
  const runtime = setup(async () => inlinePng(referencePixels));
  const invoke = h.invoke.getMockImplementation()!;
  let savedReview = false;
  h.invoke.mockImplementation(async (command: string, args: Record<string, any>) => {
   const result = await invoke(command, args);
   if (command === 'chat_upsert_tool_call' && args.call.toolName === quality && args.call.status === 'completed') {
    savedReview = true;
    await runtime.stop(last().conversationId);
   }
   return result;
  });
  h.replies.push(
   call('build', { script: 'build()' }, python), call('fresh-view', {}, view),
   call('needs-fix', { status: 'needs_improvement', issues: ['握把过渡太直'],
    correctionPlan: '重新拟合握把导轨。', blockedReason: '' }, DSH_RHINO_VISUAL_REVIEW_TOOL),
  );
  executed.mockImplementation(async name => name === python ? writeReceipt : {
   ...shot, transientRhinoImages: [{ mimeType: 'image/png', data: viewportPixels }],
  });
  await runtime.sendMessage('根据参考图帮我建模', [reference], undefined, undefined, undefined, 'rhino');
  expect(savedReview).toBe(true);
  expect(h.requests).toHaveLength(3);
  expect(last().status).toBe('cancelled');
  expect(executed.mock.calls.map(([name]) => name)).toEqual([python, view]);
 });
 it('uses all fifteen actual refinement rounds when a defect persists',async()=>{
  h.replies.push(call('initial',{script:'build()'},python),call('first-view',{},view),improve('review-0'));
  for(let i=1;i<=15;i++)h.replies.push(call(`edit-${i}`,{script:`fix_${i}()`},python),call(`view-${i}`,{},view),improve(`review-${i}`));
  h.replies.push(text('Still has material differences.'));
  executed.mockImplementation(async(name:string)=>name===python?writeReceipt:shot);
  await send();
  expect(executed.mock.calls.map(([name])=>name)).toEqual(Array.from({length:16},()=>[python,view]).flat());
  expect(last().status).toBe('error');
  expect(last().content).toContain('已完成 15 轮自动修正');
 });
 it('can finish a fourth refinement when successive native reviews identify different work',async()=>{
  const issues = ['过渡曲面起伏','中心孔过小','配合面未对齐','轮廓圆角缺失'];
  h.replies.push(call('initial',{script:'build()'},python),call('initial-view',{},view));
  for (const [index,issue] of issues.entries()) {
   h.replies.push(call('review-'+index,{status:'needs_improvement',issues:[issue],correctionPlan:'修正'+issue,blockedReason:''},DSH_RHINO_VISUAL_REVIEW_TOOL),
    call('edit-'+index,{script:'fix_'+index+'()'},python),call('view-'+index,{},view));
  }
  h.replies.push(pass(),text('已完成修正。'));
  executed.mockImplementation(async(name:string)=>name===python?writeReceipt:shot);
  await send();
  expect(executed.mock.calls.filter(([name])=>name===python)).toHaveLength(5);
  expect(last().status).toBe('completed');
 });
 it('does not route a model-manufactured quality verdict outside a review, or gate read-only requests',async()=>{
  h.replies.push(text('这里只分析，没有修改模型。'));
  await setup(async () => inlinePng(referencePixels)).sendMessage('只分析图片，不要建模',[reference],undefined,undefined,undefined,'rhino');
  expect(executed).not.toHaveBeenCalled();
  expect(h.requests.every(r=>!r.tools.some((tool:any)=>tool.function.name===quality))).toBe(true);
  expect(last().status).toBe('completed');
 });
 it('does not accept a review when viewport metadata arrives without image bytes', async () => {
  h.replies.push(
   call('initial', { script: 'build()' }, python),
   call('empty-view', {}, view),
   call('forged-review', { status: 'complete', issues: [], correctionPlan: '', blockedReason: '' }, DSH_RHINO_VISUAL_REVIEW_TOOL),
   text('The model matches the reference.'),
  );
  executed.mockImplementation(async name => name === python ? writeReceipt : {
   source: 'rhino', documentId: 12, content: 'no pixels', viewportImageCount: 1,
  });
  await setup(async () => inlinePng(referencePixels)).sendMessage('根据参考图帮我建模', [reference], undefined, undefined, undefined, 'rhino');
  expect(executed.mock.calls.map(([name]) => name)).toEqual([python, view]);
  expect(JSON.stringify(h.requests[2].messages)).toContain(referencePixels);
  expect(JSON.stringify(h.requests[2].messages)).not.toContain('Read-only observation from the bound local Rhino viewport');
  const assistant = last();
  const rejected = assistant.toolCalls.find(c => c.toolName === DSH_RHINO_VISUAL_REVIEW_TOOL);
  expect(rejected?.status).toBe('error');
  expect(JSON.parse(rejected!.resultJson!)).toMatchObject({ kind: 'dsh_rhino_guard', dispatched: false });
  expect(assistant.toolCalls.some(c => c.toolName === quality)).toBe(false);
  expect(assistant.status).toBe('error');
  expect(assistant.content).not.toContain('The model matches the reference.');
 });
 it('continues a corrected build after read-only verification without another recovery pass',async()=>{
  h.replies.push(call('failure',{script:'bad()'},python),call('read',{},'rhino_native_g1_get_canvas_graph'),call('corrected',{script:'fixed()'},python),call('verify',{},'rhino_native_g1_get_canvas_graph'),
   call('recovered-view', {}, view), improve('recovered-review'), call('finish-stage',{script:'finish_stage()'},python),call('fresh-view',{},view),pass(),text('已复核。'));
  executed.mockImplementation(async(name:string)=>{
   if(name===python&&executed.mock.calls.filter(([n])=>n===name).length===1)throw confirmedWriteFailure('type mismatch');
   return name===python?writeReceipt:name===view?shot:graphReadReceipt;
  });
  await send();
  expect(executed.mock.calls.map(([name])=>name)).toEqual([python,'rhino_native_g1_get_canvas_graph',python,'rhino_native_g1_get_canvas_graph',view,python,view]);
  expect(h.requests[4].tools.map((tool:any)=>tool.function.name)).toContain(python);
  expect(last().status).toBe('completed');
 });
});
describe('bundled Rhino product-modeling Skill resources in the real Chat tool loop',()=>{
 it.each(['chat', 'canvas'] as const)('includes the selected design guide without enabling the Rhino reference tool in unbound %s',async productProfile=>{
  const runtime = setup(undefined, { productProfile, conversationScope: productProfile === 'chat' ? 'desktop' : 'canvas' });
  const { id } = await runtime.newConversation();
  selectChatSkill(id, RHINO_DESIGN_SOP_SKILL_ID);
  h.replies.push({content:'建议准备六视图和灯罩直径。',toolCalls:[]});
  await runtime.sendMessage('我需要准备哪些参考资料？');
  expect(last().status, last().content).toBe('completed');
  expect(JSON.stringify(h.requests[0].messages)).toContain('在俯视图核对宽深比');
  expect(JSON.stringify(h.requests[0].tools)).not.toContain(RHINO_MODELING_SKILL_RESOURCE_TOOL);
  expect(executed).not.toHaveBeenCalled();
 });
 it.each(['chat', 'canvas'] as const)('loads the selected Rhino skill and reads a local guide without a connected document in %s',async productProfile=>{
  const runtime = setup(undefined, { productProfile, conversationScope: productProfile === 'chat' ? 'desktop' : 'canvas' });
  const { id } = await runtime.newConversation();
  selectChatSkill(id, RHINO_MODELING_SKILL_ID);
  h.replies.push(
   call('methods', { resourcePath:'references/modeling-methods.md' }, RHINO_MODELING_SKILL_RESOURCE_TOOL),
   {content:'已查阅建模方法。',toolCalls:[]},
  );
  await runtime.sendMessage('说明曲面接缝的返修方法');
  expect(last().status, last().content).toBe('completed');
  expect(h.requests[0].messages).toContainEqual(expect.objectContaining({ content: expect.stringContaining(RHINO_PRODUCT_MODELING_INSTRUCTION) }));
  expect(JSON.stringify(h.requests[0].messages)).not.toContain('NetworkSrf');
  expect(JSON.stringify(h.requests[1].messages)).toContain('NetworkSrf');
  expect(executed).not.toHaveBeenCalled();
 });
 it('offers a fixed modeling reference on demand without preloading the entire Skill into the first request',async()=>{
  h.replies.push(
   call('load-modeling-methods',{resourcePath:'references/modeling-methods.md'},RHINO_MODELING_SKILL_RESOURCE_TOOL),
   {content:'I reviewed the bundled construction-method guide and can now compare candidate geometry routes.',toolCalls:[]},
  );
  executed.mockImplementation(async(name:string,args?:Record<string,unknown>)=>name===RHINO_MODELING_SKILL_RESOURCE_TOOL
   ? readRhinoModelingSkillResource(args?.resourcePath)
   : {source:'rhino',content:'unexpected'});
  await setup().sendMessage('Which editable method suits this geometry?',[],undefined,undefined,undefined,'rhino');
  expect(h.requests[0].tools.map((tool:any)=>tool.function.name)).toContain(RHINO_MODELING_SKILL_RESOURCE_TOOL);
  expect(JSON.stringify(h.requests[0].messages)).toContain('Load the one relevant to the present construction or acceptance step');
  expect(JSON.stringify(h.requests[0].messages)).not.toContain('交付目标与执行边界');
  expect(JSON.stringify(h.requests[0].messages)).not.toContain('NetworkSrf');
  expect(executed).toHaveBeenCalledOnce();
  expect(executed).toHaveBeenCalledWith(RHINO_MODELING_SKILL_RESOURCE_TOOL,{resourcePath:'references/modeling-methods.md'},expect.anything());
  expect(JSON.stringify(h.requests[1].messages)).toContain('NetworkSrf');
  expect(JSON.stringify(h.requests[1].messages)).toContain('MatchSrf');
  expect(last().status).toBe('completed');
 });
});

it('rejects a claimed editable NURBS delivery when the only verified result is a mesh', async () => {
  executed.mockResolvedValueOnce({
    source: 'rhino', documentId: 12, geometryVerification: {
      status: 'passed', documentChanged: true, addedCount: 1, changedCount: 0, deletedCount: 0,
      added: [{ id: 'shell', geometryType: 'Mesh', valid: true }], changed: [], deleted: [], truncated: false,
    },
  });
  h.replies.push(call('mesh-shell', { script: 'stage=DrawerGeometryStage();print(stage.commit())' }, 'rhino_native_run_python'),
    { content: '可编辑外壳完成。', toolCalls: [] });
  await setup().sendMessage('请建模，要求 NURBS 曲面，不要网格', [], undefined, undefined, undefined, 'rhino');
  expect(last().status).toBe('error');
  expect(last().content).toContain('产品特征未验收');
  expect(executed).toHaveBeenCalledTimes(1);
});

it.each(['verified', 'readback failed', 'empty workspace'])('offers a panel draft only after verified 3DM readback (%s)', async outcome => {
  const name = RHINO_HEADLESS_BUILD_TOOL;
  const release = vi.fn();
  const verified = outcome === 'verified';
  const exportModel = vi.fn(async () => {
    if (outcome === 'empty workspace') throw new Error('There is no model to export.');
    return { files: [{ format: '3dm', path: 'C:/fixture/draft.3dm' }], readback: { verified } };
  });
  const prepare = vi.fn(async () => ({ context: '{}', documentName: '测试草稿', release, exportModel }));
  const runtime = setup(undefined, { additionalTools: (id, source) => {
    if (source !== 'rhino') return [];
    const tool: RhinoNativeTool = {
      name, description: 'Build one draft part', readOnly: false, destructive: false, workflowPhase: 'build',
      inputSchema: { type: 'object', properties: { operation: { type: 'string' } } },
    };
    registerRhinoNativeTools(id, [tool]);
    return [{ type: 'function', function: { name, description: tool.description, parameters: tool.inputSchema } }];
  } });
  executed.mockResolvedValueOnce({ committed: true, operation: 'box', objects: [nativePart('body', bodyPart.id, 'Brep')] });
  h.replies.push(call('draft-box', { operation: 'box' }, name), { content: '草稿完成。', toolCalls: [] });
  await runtime.sendMessage('帮我建模', [], undefined, undefined, undefined, 'rhino', undefined, undefined, prepare);
  expect(release).toHaveBeenCalledTimes(1);
  expect(exportModel).toHaveBeenCalledTimes(1);
  expect(last().status).toBe(verified ? 'completed' : 'error');
  if (!verified) expect(last().content).not.toContain('后台模型已保留');
  if (outcome === 'empty workspace') expect(last().content).toContain('当前后台工作区没有可导出的模型');
  expect(last().toolCalls.some(receipt => receipt.toolName === 'rhino_headless_export')).toBe(verified);
});

describe('official Rhino follow-through after safe investigation', () => {
 const python = 'rhino_native_run_python', read = 'rhino_native_get_context';
 const registry: RhinoNativeTool[] = [
  { ...tools.find(tool => tool.name === python)!, rawName: 'run_python', transport: 'official-mcp', targetMode: 'draft',
    inputSchema: { type: 'object', properties: { script: { description: 'Script' } }, required: ['script'] } },
  { name: read, rawName: 'get_context', transport: 'official-mcp', targetMode: 'draft', readOnly: true, destructive: false,
    description: 'Read bound document state', inputSchema: { type: 'object', properties: {} } },
 ];
 const officialRuntime = () => setup(undefined, { additionalTools(id, source) {
  if (source !== 'rhino') return [];
  registerRhinoNativeTools(id, registry);
  return registry.map(tool => ({ type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } }));
 } });
 const task = () => officialRuntime().sendMessage('用 Rhino 9 建模一个壳体', [], undefined, undefined, undefined, 'rhino');
 const context = (count = 0) => ({ source: 'rhino', documentId: 12, officialMcp: true,
    content: JSON.stringify({ payload: { document: { objectCount: count, layerCount: 1 } } }) });
 const probe = { ...unchangedReceipt, officialMcp: true, content: 'probe_brep_signature' };
 const inspect = call('probe', { script: 'import Rhino.Geometry as rg\nprint(rg.Brep.CreateBooleanDifference)' }, python);
 it('routes a safe signature probe and original script through the bound Python tool without exposing target fields', async () => {
  const script = 'doc.Objects.AddBrep(part)';
  const inspectMethods = ['Intersection.CurveBrep', 'Brep.CreateFromLoft', 'Brep.CapPlanarHoles', 'Mesh.SolidOrientation', 'Curve.CreateInterpolatedCurve'];
  executed.mockResolvedValueOnce(probe).mockResolvedValueOnce({ ...writeReceipt, officialMcp: true });
  h.replies.push(call('query', {inspectMethods}, python),
    call('parts', {script}, python), text('已完成。'));
  await task();
  expect(JSON.stringify(h.requests[0].tools)).not.toContain('roundedRectangleSections');
  expect(executed).toHaveBeenCalledTimes(2);
  expect(executed).toHaveBeenNthCalledWith(1, python, {script:expect.stringContaining(JSON.stringify(inspectMethods))}, expect.anything());
  expect(registry[0].inputSchema.required).toEqual(['script']);
  expect(JSON.parse(last().toolCalls[0].argumentsJson)).toEqual({ inspectMethods });
  expect(executed).toHaveBeenNthCalledWith(2, python, {script}, expect.anything());
  expect(last().status, last().content).toBe('completed');
 });
 it('rejects an obsolete template locally and accepts a replacement script in the same turn', async () => {
  executed.mockResolvedValueOnce({ ...writeReceipt, officialMcp: true });
  h.replies.push(call('bad', {geometry:{operation:'box',size:[0,15,20]}}, python),
    call('corrected', {script:'doc.Objects.AddBrep(part)'}, python), text('已完成。'));
  await task();
  expect(executed).toHaveBeenCalledTimes(1);
  expect(last().toolCalls.map(c => c.status)).toEqual(['error','completed']);
  expect(last().status, last().content).toBe('completed');
 });
 const build = call('build', { script: 'doc.Objects.AddBrep(part)' }, python);
 const promise = '没找到工程图，接下来我会建模并检查结果。';
 const text = (content: string) => ({ content, toolCalls: [] });
 it('rejects a wildcard Brep probe before dispatch and continues with an explicit alias', async () => {
  const corrected = 'import Rhino.Geometry as G\nprint(G.Brep.CreateFromLoft.__doc__)';
  executed.mockResolvedValueOnce(probe).mockResolvedValueOnce({ ...writeReceipt, officialMcp: true });
  h.replies.push(call('wildcard', { script: 'from Rhino.Geometry import *; print(Brep.CreateFromLoft.__doc__)' }, python),
    call('explicit', { script: corrected }, python), build, text('已完成。'));
  await task();
  expect(JSON.stringify(h.requests[1].messages)).toContain('rg.Brep');
  expect(executed).toHaveBeenCalledTimes(2);
  expect(executed).toHaveBeenNthCalledWith(1, python, expect.objectContaining({ script: corrected }), expect.anything());
  expect(last().toolCalls.map(c => c.status)).toEqual(['error', 'completed', 'completed']);
  expect(last().status, last().content).toBe('completed');
 });
 it('continues a promised official build after a local read of the modeling guide', async () => {
  executed.mockResolvedValueOnce({ ...writeReceipt, officialMcp: true });
  h.replies.push(call('guide', { resourcePath: 'references/modeling-methods.md' }, RHINO_MODELING_SKILL_RESOURCE_TOOL),
    text(promise), build, text('已完成。'));
  await task();
  expect(last().status, last().content).toBe('completed');
  expect(executed.mock.calls.map(([name]) => name)).toEqual([python]);
 });
 it.each([false, true])('uses the fixed modeling guide once and reads references locally with official tools (selected=%s)', async selected => {
  const runtime = officialRuntime();
  const { id } = await runtime.newConversation();
  if (selected) selectChatSkill(id, RHINO_MODELING_SKILL_ID);
  executed.mockResolvedValueOnce({ ...writeReceipt, officialMcp: true });
  h.replies.push(call('methods', { resourcePath: 'references/modeling-methods.md' }, RHINO_MODELING_SKILL_RESOURCE_TOOL),
    build, text('完成。'));
  await runtime.sendMessage('用 Rhino 9 建模一个壳体', [], undefined, undefined, undefined, 'rhino');
  expect(last().status, last().content).toBe('completed');
  expect(JSON.stringify(h.requests[0].messages)).toContain('RHINO_OFFICIAL_AGENT_V1');
  const messages: DshTurnRequest['messages'] = h.requests[0].messages;
  const first = messages.map(m => String(m.content)).join('\n');
  expect(first.split(RHINO_PRODUCT_MODELING_INSTRUCTION)).toHaveLength(2);
  expect(first).not.toContain(RHINO_REFERENCE_IMAGE_ANALYSIS_INSTRUCTION);
  expect(first).not.toContain('NetworkSrf');
  expect(getSelectedChatSkill(id)?.id).toBe(selected ? RHINO_MODELING_SKILL_ID : undefined);
  expect(JSON.stringify(h.requests[1].messages)).toContain('NetworkSrf');
  expect(executed.mock.calls.map(([name]) => name)).toEqual([python]);
 });
 it('does not inject the modeling guide or its reader for an ordinary bound document query', async () => {
  executed.mockResolvedValueOnce(context());
  h.replies.push(call('read', {}, read), text('当前文档为空。'));
  await officialRuntime().sendMessage('请查看当前 Rhino 文档的对象数量。', [], undefined, undefined, undefined, 'rhino');
  expect(last().status, last().content).toBe('completed');
  expect(JSON.stringify(h.requests[0].messages)).not.toContain('交付目标与执行边界');
  expect(h.requests[0].tools.map((t: { function: { name: string } }) => t.function.name)).not.toContain(RHINO_MODELING_SKILL_RESOURCE_TOOL);
 });
 it('loads image guidance for a two-view inspection, with no geometry mutation or arbitrary file access', async () => {
  const readResource = (id: string, resourcePath: string) => call(id, { resourcePath }, RHINO_MODELING_SKILL_RESOURCE_TOOL);
  executed.mockResolvedValueOnce(context());
  h.replies.push(readResource('bad-path', 'references/../SKILL.md'), readResource('guide', 'references/acceptance.md'),
    call('inspect', {}, read), text('未发现可对照的对象。'));
  await officialRuntime().sendMessage('用 Rhino 9 对照两张参考图检查现有模型外形，不要修改模型。',
    ['front', 'side'].map(id => ({ id, type: 'image', path: 'C:/fixture/' + id + '.png', mimeType: 'image/png' })),
    undefined, undefined, undefined, 'rhino');
  const first = (h.requests[0].messages as DshTurnRequest['messages']).map(m => String(m.content)).join('\n');
  expect(first).toContain(RHINO_REFERENCE_IMAGE_ANALYSIS_INSTRUCTION);
  expect(first).toContain(RHINO_PRODUCT_MODELING_INSTRUCTION);
  expect(last().toolCalls.filter(c => c.toolName === RHINO_MODELING_SKILL_RESOURCE_TOOL).map(c => c.status)).toEqual(['error', 'completed']);
  expect(executed.mock.calls.map(([name]) => name)).toEqual([read]);
 });
 it.each(['text', 'finish_task'])('carries safe probe results across premature %s and excludes legacy helpers', async terminal => {
  executed.mockResolvedValueOnce(context()).mockResolvedValueOnce(probe).mockResolvedValueOnce({ ...writeReceipt, officialMcp: true });
  h.replies.push(call('read', {}, read), inspect, terminal === 'text' ? text(promise) : call('finish', { summary: promise }, 'finish_task'),
    build, text('完成。'));
  await task();
  const first = JSON.stringify(h.requests[0].messages);
  expect(first).toContain('RHINO_OFFICIAL_AGENT_V1');
  expect(first).toContain('交付目标与执行边界');
  expect(h.requests[0].tools.map((t: { function: { name: string } }) => t.function.name)).toContain(RHINO_MODELING_SKILL_RESOURCE_TOOL);
  expect(first).not.toMatch(/stage\.require_groove|stage\.preview|difference\.removedMaterialPoints/);
  expect(h.requests).toHaveLength(5);
  expect(JSON.stringify(h.requests[3].messages)).toContain('probe_brep_signature');
  expect(executed.mock.calls.map(([name]) => name)).toEqual([read, python, python]);
  expect(last().status, last().content).toBe('completed');
 });
 it('resumes once after a confirmed empty failure and a matching fresh inventory', async () => {
  executed.mockRejectedValueOnce(new RhinoDocumentGeometryWriteError(new RhinoNativeMcpToolError('cavity result count 0'), {
    ...unchangedReceipt.geometryVerification, writeFailed: true, documentWriteWasDispatched: true, verifiedEmptyDraft: true,
  })).mockResolvedValueOnce(context()).mockResolvedValueOnce({ ...writeReceipt, officialMcp: true }).mockResolvedValueOnce(context(1));
  h.replies.push(call('failed', { script: 'first_cut()' }, python), call('read', {}, read), text('接下来我会改用不同的构造方式。'),
    build, call('verify', {}, read), text('已完成。'));
  await task();
  expect(JSON.stringify(h.requests[3].messages)).toContain('cavity result count 0');
  expect(executed.mock.calls.map(([name]) => name)).toEqual([python, read, python, read]);
  expect(last().status, last().content).toBe('completed');
 });
 it('allows only one prompt after a promise without any material change', async () => {
  executed.mockResolvedValueOnce(probe);
  h.replies.push(inspect, text(promise), text(promise));
  await task();
  expect(h.requests).toHaveLength(3);
  expect(last().status).toBe('error');
 });
 it('does not combine evidence across different Rhino documents', async () => {
  executed.mockResolvedValueOnce({ ...context(), documentId: 17 }).mockResolvedValueOnce(probe);
  h.replies.push(call('read', {}, read), inspect, text(promise));
  await task();
  expect(h.requests).toHaveLength(3);
 });
 it('hands a lost receipt to the model for diagnosis without authorizing another write', async () => {
  executed.mockRejectedValueOnce(new Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: lost reply'));
  h.replies.push(build, text(promise), text('请先确认原草稿中是否已有对象。'));
  await task();
  expect(h.requests).toHaveLength(3);
  expect(JSON.stringify(h.requests[2].messages)).toContain('lost reply');
  expect(h.requests[2].tools.every((t: any) => ['desktop_control','local_project'].includes(t.function.name))).toBe(true);
  expect(executed).toHaveBeenCalledTimes(1);
  expect(last().status).toBe('error');
  expect(last().content).toContain('请先确认原草稿中是否已有对象');
 });
 it.each(['blocker', 'permission', 'question', 'read-only', 'planning', 'success', 'unverified'])('does not resume after %s', async scenario => {
  if (scenario === 'read-only') vi.spyOn(workspacePermission, 'resolveWorkspacePermission').mockResolvedValue('read_only');
  if (scenario === 'planning') vi.spyOn(workspacePermission, 'readWorkspacePreferences').mockReturnValue({ mode: 'standard', planning: true, goal: '' });
  executed.mockResolvedValueOnce(scenario === 'success' ? { ...writeReceipt, officialMcp: true } : context());
  const first = scenario === 'success' ? build : scenario === 'unverified' ? inspect : call('context', {}, read);
  const answer = scenario === 'blocker' ? '还缺许可，当前无法继续建模。'
   : scenario === 'permission' ? '等待用户授权后，我会继续建模。'
   : scenario === 'question' ? '机型是哪一款？我会建模并调整尺寸。' : promise;
  h.replies.push(first, text(answer));
  await task();
  expect(h.requests.length).toBeLessThanOrEqual(2);
  expect(executed.mock.calls.length).toBeLessThanOrEqual(1);
 });
});
