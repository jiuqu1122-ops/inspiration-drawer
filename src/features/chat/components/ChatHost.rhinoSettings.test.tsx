import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidElement, type ReactElement } from 'react';
const mocks=vi.hoisted(()=>({ states:[] as any[],cursor:0,bridge:vi.fn(),runtime:vi.fn(),canvasVisible:false,invoke:vi.fn() }));
vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), isTauri: () => true, invoke: mocks.invoke,
}));
vi.mock('react',async original=>({
  ...await original<typeof import('react')>(),
  useState:(initial:any)=>{const index=mocks.cursor++;if(index>=mocks.states.length)mocks.states[index]=typeof initial==='function'?initial():initial;
    return [mocks.states[index],(value:any)=>{mocks.states[index]=typeof value==='function'?value(mocks.states[index]):value;}];},
  useRef:(current:any)=>({current}),useEffect:()=>{},useCallback:(fn:any)=>fn,
  useSyncExternalStore:(_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock('../../designMemory/navigation',()=>({useDesignMemoryConversationRequest:()=>null}));
vi.mock('../runtime/canvasChatVisibility',()=>({useCanvasChatVisibility:()=>mocks.canvasVisible}));
vi.mock('../runtime/canvasWorkflowProgress',()=>({useCanvasWorkflowProgress:()=>null,useCanvasWorkflowConversationRequest:()=>null}));
vi.mock('../runtime/useChatRuntime',()=>({useChatRuntime:mocks.runtime}));
vi.mock('../../cloudAccountContext',()=>({useCloudAccount:()=>({scheduleQuotaRefresh:vi.fn()})}));
vi.mock('./ChatView',()=>({ChatView:()=>null}));
vi.mock('../../rhino/useRhinoBridge',()=>({useRhinoBridge:mocks.bridge,withRhinoTools:(fn:any)=>fn,getRhinoTools:()=>[],assertRhinoResultTarget:()=>{}}));
import { ChatHost, type ChatHostProps } from './ChatHost';
const AUTO='__auto__';
const props=():ChatHostProps=>({visible:true,variant:'drawer',onClose:vi.fn(),selectedItems:[],model:'chat-model',imageModel:'desktop-model',runtimeImageModel:'desktop-model',
  imageModelOptions:[{value:AUTO,label:'Auto'},{value:'desktop-model',label:'Desktop A'},{value:'rhino-model',label:'Rhino B'}],
  runtimeImageModelOptions:[{value:'desktop-model',resolutions:['1K'],aspectRatios:['1:1']},{value:'rhino-model',resolutions:['2K','4K'],aspectRatios:['16:9'],aspectRatiosByResolution:{'4k':['4096x2304']},supportedQualities:['high','max']}],
  imageResolution:'1K',imageResolutionOptions:[{value:'1K',label:'1K'}],imageAspectRatio:'1:1',imageAspectRatioOptions:[{value:'1:1',label:'Square'}],
  onImageModelChange:vi.fn(),onImageResolutionChange:vi.fn(),onImageAspectRatioChange:vi.fn(),executeTool:vi.fn(),
});
function render(p: ChatHostProps) {
  mocks.cursor = 0;
  const tree = ChatHost(p);
  const [rhino, view] = tree.props.children;
  if (isValidElement(rhino) && typeof rhino.type === 'function') {
    (rhino.type as (props: unknown) => unknown)(rhino.props);
  }
  return isValidElement(view) ? view as ReactElement<Pick<ChatHostProps, 'visible' | 'permissionCard'>> : undefined;
}
beforeEach(()=>{mocks.states.length=0;mocks.cursor=0;mocks.canvasVisible=false;vi.clearAllMocks();mocks.runtime.mockImplementation(()=>({loading:false,conversations:[],messages:[]}));});
describe('ChatHost Rhino image preference integration',()=>{
 it('lets Rhino select a different model and output settings without modifying desktop preferences',()=>{
  const p=props();render(p);
  let panel=mocks.bridge.mock.lastCall![0];
  expect(panel.imageModel).toBe(AUTO);
  expect(panel.imageModelOptions.map((v:any)=>v.value)).toContain('rhino-model');
  panel.onImageModelChange('rhino-model');render(p);
  panel=mocks.bridge.mock.lastCall![0];
  expect(panel.imageModel).toBe('rhino-model');
  expect(panel.imageResolutionOptions.map((v:any)=>v.value)).toEqual([AUTO,'2K','4K']);
  panel.onImageResolutionChange('4K');render(p);
  panel=mocks.bridge.mock.lastCall![0];
  expect(panel.imageAspectRatioOptions.map((v:any)=>v.value)).toEqual([AUTO,'4096x2304']);
  panel.onImageAspectRatioChange('4096x2304');panel.onImageQualityChange('max');render(p);
  const desktop=mocks.runtime.mock.calls[mocks.runtime.mock.calls.length-2]![0];
  const rhino=mocks.runtime.mock.calls[mocks.runtime.mock.calls.length-1]![0];
  expect(desktop).toMatchObject({conversationScope:'desktop',imageModel:'desktop-model',imageResolution:'1K',imageAspectRatio:'1:1'});
  expect(rhino).toMatchObject({conversationScope:'rhino',imageModel:'rhino-model',imageResolution:'4K',imageAspectRatio:'4096x2304',imageQuality:'max'});
  expect(p.onImageModelChange).not.toHaveBeenCalled();expect(p.onImageResolutionChange).not.toHaveBeenCalled();expect(p.onImageAspectRatioChange).not.toHaveBeenCalled();
 });
});

describe('ChatHost permission requests', () => {
  beforeEach(() => {
    mocks.canvasVisible = true;
    mocks.runtime.mockReturnValue({ loading: false, conversations: [], messages: [], activeConversationId: 'A' });
    mocks.invoke.mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { userAgent: 'Windows NT 10.0' });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(['drawer', 'canvas'] as const)('notifies once without task details and waits for a decision in %s', async variant => {
    const p: ChatHostProps = { ...props(), variant,
      workbench: variant === 'drawer' ? { active: true, historyTarget: null, onHistorySelect: vi.fn() } : undefined };
    render(p);
    const [chat, rhino] = mocks.runtime.mock.calls.map(([options]) => options);
    expect(rhino?.confirmFullPermission).toBeUndefined();
    const reason = 'private task and command';
    const answer = vi.fn();
    const decision = chat.confirmFullPermission(reason, 'A', new AbortController().signal).then(answer);
    expect(render(p)?.props.permissionCard?.reason).toBe(reason);
    const pending = render(p)?.props.permissionCard;
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('show_system_notification', {
      title: '聊天任务需要完全权限', body: '请回到应用，在聊天输入框上方选择是否切换权限。',
    });
    await Promise.resolve();
    expect(answer).not.toHaveBeenCalled();
    pending?.resolve(variant === 'canvas');
    await decision;
    expect(answer).toHaveBeenCalledWith(variant === 'canvas');
    expect(render(p)?.props.permissionCard).toBeUndefined();
  });

  it('keeps the decision in chat when notifications are denied and clears it on abort', async () => {
    vi.stubGlobal('Notification', { permission: 'denied' });
    const p: ChatHostProps = { ...props(), variant: 'canvas' };
    render(p);
    const { confirmFullPermission } = mocks.runtime.mock.calls[0][0];
    const controller = new AbortController();
    const decision = confirmFullPermission('test', 'A', controller.signal);
    expect(render(p)?.props.permissionCard).toBeDefined();
    controller.abort();
    expect(await decision).toBe(false);
    expect(render(p)?.props.permissionCard).toBeUndefined();
    expect(await confirmFullPermission('aborted', 'A', controller.signal)).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('leaves the in-app decision available after a Windows notification error', async () => {
    mocks.invoke.mockRejectedValueOnce(new Error('notifications unavailable'));
    const p: ChatHostProps = { ...props(), variant: 'canvas' };
    render(p);
    const { confirmFullPermission } = mocks.runtime.mock.calls[0][0];
    const decision = confirmFullPermission('test', 'A', new AbortController().signal);
    await Promise.resolve();
    render(p)?.props.permissionCard?.resolve(false);
    expect(await decision).toBe(false);
    expect(mocks.invoke).toHaveBeenCalledOnce();
  });
});

describe('ChatHost product surfaces', () => {
  it('passes live canvas ownership to main chat and keeps Rhino separate', () => {
    let activeId: string | undefined = 'board-a';
    const getActiveCanvasId = () => activeId;
    render({ ...props(), productProfile: 'chat', getActiveCanvasId });
    const [chat, rhino] = mocks.runtime.mock.calls.map(([options]) => options);
    expect(chat).toMatchObject({ productProfile: 'chat', conversationScope: 'desktop', getActiveCanvasId });
    expect(chat.getActiveCanvasId()).toBe('board-a');
    activeId = undefined;
    expect(chat.getActiveCanvasId()).toBeUndefined();
    expect(rhino).toMatchObject({ conversationScope: 'rhino', defaultExecutionSource: 'rhino' });
    expect(rhino.getActiveCanvasId).toBeUndefined();
  });

  it('shows the independent Canvas Chat only when its toolbar entry and the canvas are active', () => {
    const getActiveCanvasId = () => 'board-a';
    const canvasProps: ChatHostProps = { ...props(), variant: 'canvas', productProfile: 'canvas', getActiveCanvasId };
    expect(render(canvasProps)).toBeUndefined();
    mocks.canvasVisible = true;
    expect(render({ ...canvasProps, visible: false })).toBeUndefined();
    expect(render(canvasProps)?.props.visible).toBe(true);
    expect(mocks.runtime.mock.lastCall?.[0]).toMatchObject({
      productProfile: 'canvas', conversationScope: 'canvas', getActiveCanvasId,
    });
    expect(mocks.bridge).not.toHaveBeenCalled();
  });
});
