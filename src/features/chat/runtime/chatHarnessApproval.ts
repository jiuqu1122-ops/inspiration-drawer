import { invoke } from '@tauri-apps/api/core';
import type { ChatToolCall } from '../model/chatTypes';
import { CREATE_DSH_PLUGIN, prepareChatPluginDraft, validateChatPluginDraft } from '../tools/chatPluginDraft';
import { isDshInstalledPluginTool } from '../tools/dshInstalledPlugins';

export class ChatApprovalVerificationError extends Error {}

/** The user's negative choice is final even if the notifier is offline. Only
 * an affirmative gesture AND a matching official one-shot receipt can allow. */
export async function reviewChatApproval(conversationId: string, call: ChatToolCall, allowOnce: boolean) {
  if (!conversationId || call.status !== 'awaiting-approval') throw new ChatApprovalVerificationError('这项请求已不在等待确认。');
  if (allowOnce && call.toolName === CREATE_DSH_PLUGIN) {
    // The local draft cache can expire while the user reads the approval card.
    // Recheck its displayed workspace and original draft before issuing a receipt.
    try {
      const root = JSON.parse(call.resultJson ?? '{}')?.proposal?.pluginDraftRoot;
      if (typeof root !== 'string' || !root.trim()) throw new Error('Missing draft workspace');
      const draft = validateChatPluginDraft(JSON.parse(call.argumentsJson));
      await prepareChatPluginDraft(draft, root, { conversationId, messageId: call.messageId, toolCallId: call.id });
    } catch {
      throw new ChatApprovalVerificationError('无法核验原插件草稿和保存目录。请在当前工作区重新发起创建。');
    }
  }
  const review = invoke<{outcome:string; callId:string; messageId:string; conversationId:string; approvalToken?:string}>('desktop_harness_capability', {
    conversationId, request:{ operation:'approval_review', toolName:call.toolName, messageId:call.messageId, callId:call.id, allowOnce },
  });
  const verify = async () => {
    const receipt = await review.catch(() => { throw new ChatApprovalVerificationError('未能核验一次性确认。操作未执行，可以重试或拒绝。'); });
    if (receipt?.callId !== call.id || receipt.messageId !== call.messageId || receipt.conversationId !== conversationId
      || receipt.outcome !== (allowOnce ? 'allowed-once' : 'rejected')) {
      throw new ChatApprovalVerificationError('一次性确认无效。操作未执行，可以重试或拒绝。');
    }
    if (isDshInstalledPluginTool(call.toolName)) {
      if (!receipt.approvalToken) throw new ChatApprovalVerificationError('插件确认缺少原生凭据。');
      const result = await invoke<{recorded: boolean}>('desktop_harness_capability', {
        conversationId, request: { operation: 'plugin_decide', name: call.toolName, messageId: call.messageId,
          callId: call.id, outcome: receipt.outcome, approvalToken: receipt.approvalToken },
      }).catch(() => { throw new ChatApprovalVerificationError('未能提交插件的一次性确认。操作未执行，可以重新发起。'); });
      if (!result?.recorded) throw new ChatApprovalVerificationError('插件调用已过期，请重新发起。');
    }
    return allowOnce;
  };
  if (!allowOnce) { void verify().catch(() => {}); return false; }
  return verify();
}
