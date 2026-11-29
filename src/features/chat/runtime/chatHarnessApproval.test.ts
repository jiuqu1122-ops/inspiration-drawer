import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { ChatToolCall } from '../model/chatTypes';
import { reviewChatApproval } from './chatHarnessApproval';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const call: ChatToolCall={id:'c1',messageId:'m1',toolName:'create_layered_psd',argumentsJson:'{}',status:'awaiting-approval',createdAt:10};
const ok={callId:'c1',messageId:'m1',conversationId:'session',outcome:'allowed-once'};
beforeEach(()=>{ vi.mocked(invoke).mockReset(); });
describe('只允许用户本次明确批准的同一调用',()=>{
  it('拒绝不会因 sidecar 离线被升级成批准',async()=>{vi.mocked(invoke).mockRejectedValue(new Error('offline')); expect(await reviewChatApproval('session',call,false)).toBe(false);});
  it.each([{outcome:'rejected'},{callId:'old'},{conversationId:'other'},{messageId:'other'}])('拒绝无效回执 %j',async patch=>{
    vi.mocked(invoke).mockResolvedValue({...ok,...patch}); await expect(reviewChatApproval('session',call,true)).rejects.toThrow('未执行'); });
  it('有效确认只调用一次本地问答服务，不调用模型或扣费',async()=>{vi.mocked(invoke).mockResolvedValue(ok); expect(await reviewChatApproval('session',call,true)).toBe(true);expect(invoke).toHaveBeenCalledTimes(1);expect(invoke).toHaveBeenCalledWith('desktop_harness_capability', {conversationId:'session',request:{operation:'approval_review',callId:'c1',messageId:'m1',toolName:'create_layered_psd',allowOnce:true}});});
  it('uses a verified native receipt to release exactly one prepared plugin call', async () => {
    const plugin = { ...call, toolName: 'plugin_manager' };
    vi.mocked(invoke).mockResolvedValueOnce({ ...ok, approvalToken: 'native-proof' }).mockResolvedValueOnce({ recorded: true });
    await expect(reviewChatApproval('session', plugin, true)).resolves.toBe(true);
    expect(invoke).toHaveBeenNthCalledWith(2, 'desktop_harness_capability', {
      conversationId: 'session',
      request: { operation: 'plugin_decide', name: 'plugin_manager', messageId: 'm1', callId: 'c1',
        outcome: 'allowed-once', approvalToken: 'native-proof' },
    });
  });
  it('does not relay unsigned approvals and refuses expired plugin calls', async () => {
    const plugin = { ...call, toolName: 'plugin_market' };
    vi.mocked(invoke).mockResolvedValueOnce(ok);
    await expect(reviewChatApproval('session', plugin, true)).rejects.toThrow('原生凭据');
    expect(invoke).toHaveBeenCalledTimes(1);
    vi.mocked(invoke).mockResolvedValueOnce({ ...ok, approvalToken: 'native-proof' }).mockResolvedValueOnce({ recorded: false });
    await expect(reviewChatApproval('session', plugin, true)).rejects.toThrow('已过期');
  });
  it('revalidates the exact plugin draft and workspace before reviewing a fresh click', async () => {
    const root = 'C:\\fixture-workspace';
    const draft = {
      name: 'fixture-plugin', description: 'Fixture plugin',
      panel: { title: 'Panel', source: 'function Panel() { return null; }' },
    };
    const callToSave = { ...call, toolName: 'create_dsh_plugin', argumentsJson: JSON.stringify(draft),
      resultJson: JSON.stringify({ proposal: { pluginDraftRoot: root } }) };
    vi.mocked(invoke).mockResolvedValueOnce({ prepared: true }).mockResolvedValueOnce(ok);
    await expect(reviewChatApproval('session', callToSave, true)).resolves.toBe(true);
    expect(invoke).toHaveBeenNthCalledWith(1, 'desktop_harness_capability', {
      conversationId: 'session', request: { operation: 'plugin_draft_prepare', draft, expectedRoot: root, messageId: 'm1', callId: 'c1' },
    });
    expect(invoke).toHaveBeenNthCalledWith(2, 'desktop_harness_capability', {
      conversationId: 'session', request: { operation: 'approval_review', toolName: 'create_dsh_plugin', messageId: 'm1', callId: 'c1', allowOnce: true },
    });
    vi.mocked(invoke).mockClear().mockRejectedValueOnce(new Error('workspace changed'));
    await expect(reviewChatApproval('session', callToSave, true)).rejects.toThrow('无法核验原插件草稿');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
