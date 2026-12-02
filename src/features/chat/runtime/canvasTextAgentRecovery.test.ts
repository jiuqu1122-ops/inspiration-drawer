import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { DEFAULT_AGENT_SETTINGS, type AgentCanvasVisualReference } from '../../agentModel';
import type { CanvasImageItem } from '../../canvasModel';
import { DESIGN_QUALITY_GUIDANCE } from '../../designQualityGuidance';
import { MAX_INLINE_VISION_BYTES } from '../context/chatRequestSize';
import { buildCanvasTextAgentUserContentImpl, runCanvasTextAgentNodeImpl, runCanvasTextAgentTargetImpl } from './chatCanvasActions';
import type { ChatProviderResult } from './chatStream';
import type { DshTurnRequest } from './dshTurnClient';

vi.mock('@tauri-apps/api/core', async () => ({
  invoke: vi.fn(), Channel: (await import('./testSupport/dshTestTransport')).DshTestChannel,
}));
vi.mock('../../cloudAccountQuotaRefresh', () => ({ scheduleCloudAccountQuotaRefresh: vi.fn() }));

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('window', new EventTarget());
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// Only the native transport is fake: real canvas action -> real DSH bridge -> Channel round -> write -> ACK.
type Native = {
  conversationId: string; request: DshTurnRequest; events: { onmessage: (value: unknown) => void };
};
function scenario(wallet = true, references: AgentCanvasVisualReference[] = []) {
  const target: CanvasImageItem = { id: 'text-node', x: 0, y: 0, width: 400, height: 320, textMode: 'agent',
    item: { id: 'text-asset', type: 'text', content: '写一个产品展示脚本', remark: '旧结果', createdAt: 1 } };
  const ref = { current: [target] };
  const notices = vi.fn();
  const write = vi.fn(async (_id: string, output: string) => { target.item.remark = output; });
  const running = vi.fn();
  const entered = gate<Native>();
  const finish = gate<ChatProviderResult>();
  const ack = vi.fn(async (_requestId: string) => {});
  const calls = () => vi.mocked(invoke).mock.calls.map(([cmd]) => cmd);
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === 'desktop_dsh_turn') { entered.resolve(args as Native); return finish.promise; }
    if (cmd === 'agent_ack_wallet_task') return ack((args as {requestId: string}).requestId);
    if (cmd === 'desktop_dsh_cancel') return;
    throw new Error('Forbidden legacy or tool IPC: ' + cmd);
  });
  const ctx = {
    agentModelRef: { current: 'saved-direct-model' }, canvasItemsRef: ref,
    canvasAgent: { settings: { ...DEFAULT_AGENT_SETTINGS, apiProvider: wallet ? 'unmind-wallet' : 'openai-compatible',
      apiCredentialSource: wallet ? 'cloud_wallet' : 'user_settings' }, executeExternalTool: vi.fn(), saveSettings: vi.fn() },
    getCanvasTextInputsForNode: () => [], getCanvasAgentVisualReferencesForNodeInputs: () => references,
    prepareCanvasAgentVisualReferences: async () => references, getCanvasContextRoutingTargetsForAgent: () => [],
    buildCanvasTextAgentUserContent: (text: string, refs: AgentCanvasVisualReference[]) => buildCanvasTextAgentUserContentImpl({}, text, refs),
    showToast: notices,
  };
  const run = () => runCanvasTextAgentNodeImpl({
    canvasItemsRef: ref, canvasTextAgentRunningIds: [], canvasTextAreaRefs: { current: {} }, canvasTextOutputAreaRefs: { current: {} },
    canvasTextOutputDraftTimersRef: { current: {} }, canvasTextOutputDraftValuesRef: { current: {} },
    commitCanvasTextDraft: vi.fn(), getCanvasAiErrorSummary: String, pushCanvasUndoSnapshot: vi.fn(),
    setCanvasTextAgentRunning: running, showToast: notices, updateCanvasSelection: vi.fn(), updateCanvasTextOutputItem: write,
    runCanvasTextAgentTarget: (node, options) => runCanvasTextAgentTargetImpl(ctx, node, options),
  }, target.id);
  async function start() {
    const done = run();
    const native = await Promise.race([entered.promise, done.then(() => { throw Error('No DSH submission: '+JSON.stringify(notices.mock.calls)); })]);
    const receipt = (extra: Partial<ChatProviderResult> = {}): ChatProviderResult => ({
      requestId: native.request.requestId, content: '  按节点要求生成  ', toolCalls: [], ...extra,
    });
    const emit = (result: ChatProviderResult) => native.events.onmessage({ type: 'round', requestId: native.request.requestId, round: 1, result });
    return { done, native, receipt, emit };
  }
  return { start, run, ctx, ref, target, write, running, notices, ack, calls, finish };
}

describe('canvas DSH receipt delivery', () => {
  it.each([true,false])('uses only DSH (wallet=%s), keeping model, billing class and prepared multimodal data', async wallet => {
    const source = 'data:image/png;base64,' + 'A'.repeat(4 * Math.ceil((MAX_INLINE_VISION_BYTES+1)/3));
    const s = scenario(wallet, [{ id:'ref', nodeId:'ref-node', name:'参考图', mediaType:'image', source }]);
    const { native, done, emit, receipt } = await s.start();
    expect(native.request).toMatchObject({ requestId:expect.stringMatching(/^canvas_text_agent_/), usageContext:'canvas_text_agent',
      model:'default', tools:[], stream:false });
    expect(native.request.messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining(DESIGN_QUALITY_GUIDANCE) });
    const parts = native.request.messages[1].content as { type: string; image_url?: { url: string; detail: string } }[];
    const image = parts.find(part => part.type === 'image_url')?.image_url;
    expect(image?.url === source).toBe(true); expect(image?.detail).toBe('low');
    const result=receipt(); emit(result); s.finish.resolve(result); await done;
    expect(s.write).toHaveBeenCalledExactlyOnceWith('text-node','按节点要求生成');
    expect(s.ack).toHaveBeenCalledExactlyOnceWith(result.requestId);
    expect(s.calls()).toEqual(['desktop_dsh_turn','agent_ack_wallet_task']);
  });

  it('waits for the actual node write; duplicate receipt and final return do not perform effects twice', async () => {
    const s=scenario(); const writing=gate<void>(), release=gate<void>();
    s.write.mockImplementation(async (_id,text) => { writing.resolve(); await release.promise; s.target.item.remark=text; });
    const { done, receipt, emit }=await s.start(); const result=receipt();
    emit(result); emit(result); s.finish.resolve(result); await writing.promise;
    expect(s.calls()).toEqual(['desktop_dsh_turn']); expect(s.target.item.remark).toBe('旧结果');
    release.resolve(); await done;
    expect(s.target.item.remark).toBe('按节点要求生成'); expect(s.write).toHaveBeenCalledTimes(1);
    expect(s.calls()).toEqual(['desktop_dsh_turn','agent_ack_wallet_task']);
  });

  it.each(['deleted','replaced','async write failure','silent no-op','reasoning only','tool call'] as const)('never ACKs an unapplied receipt (%s)', async reason => {
    const s=scenario(); const { done,receipt,emit }=await s.start();
    if(reason==='deleted') s.ref.current=[];
    if(reason==='replaced') s.ref.current=[{...s.target,item:{...s.target.item,id:'different-asset'}}];
    if(reason==='silent no-op') s.write.mockResolvedValueOnce(undefined);
    if(reason==='async write failure') s.write.mockRejectedValueOnce(new Error('写回失败'));
    const result=receipt(reason==='reasoning only' ? {content:' \u200b',reasoning:'仅有推理'} :
      reason==='tool call' ? {toolCalls:[{id:'x',name:'unoffered',arguments:'{}'}]} : {});
    emit(result); s.finish.resolve(result); await done;
    expect(s.target.item.remark).toBe('旧结果'); expect(s.ack).not.toHaveBeenCalled();
    expect(s.calls()).toEqual(['desktop_dsh_turn','desktop_dsh_cancel']);
    expect(s.running).toHaveBeenLastCalledWith('text-node',false);
  });

  it.each([true,false])('does not replay an uncertain submission (wallet=%s)', async wallet => {
    const s=scenario(wallet); vi.mocked(invoke).mockRejectedValue(new Error('operation timed out'));
    await s.run(); expect(s.calls()).toEqual(['desktop_dsh_turn']);
    expect(s.write).not.toHaveBeenCalled(); expect(s.ack).not.toHaveBeenCalled(); expect(s.target.item.remark).toBe('旧结果');
  });

  it('writes a workflow-local node even when the visible canvas has changed', async () => {
    const s = scenario();
    s.ref.current = [];
    const backing = [{ ...s.target, item: { ...s.target.item } }];
    const applied = gate<void>();
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === 'agent_ack_wallet_task') {
        expect(backing[0].item.remark).toBe('工作流结果');
        return;
      }
      if (cmd !== 'desktop_dsh_turn') throw Error('Unexpected IPC: ' + cmd);
      const { request, events } = args as Native;
      const result = { requestId: request.requestId, content: '工作流结果', toolCalls: [] };
      events.onmessage({ type: 'round', requestId: request.requestId, round: 1, result });
      return result;
    });
    const done = runCanvasTextAgentTargetImpl(s.ctx, backing[0], {
      sourceItems: () => backing, getLatestTarget: () => backing[0],
      updateTextOutput: async text => {
        await applied.promise;
        backing[0] = { ...backing[0], item: { ...backing[0].item, remark: text } };
      },
    });
    expect(s.calls()).toEqual(['desktop_dsh_turn']);
    applied.resolve();
    await expect(done).resolves.toBe('工作流结果');
    expect(s.calls()).toEqual(['desktop_dsh_turn', 'agent_ack_wallet_task']);
    expect(s.target.item.remark).toBe('旧结果');
  });

  it('keeps the written answer and never starts another model turn on ACK failure', async () => {
    const s=scenario(); s.ack.mockRejectedValueOnce(new Error('ACK outcome unknown'));
    const {done,receipt,emit}=await s.start(); const result=receipt(); emit(result); s.finish.resolve(result); await done;
    expect(s.calls()).toEqual(['desktop_dsh_turn','agent_ack_wallet_task']); expect(s.write).toHaveBeenCalledTimes(1);
    expect(s.target.item.remark).toBe('按节点要求生成');
  });
});
