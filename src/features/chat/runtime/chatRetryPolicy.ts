import { READ_CHAT_ATTACHMENT } from '../attachments/chatAttachmentPages';
import { SEARCH_CHAT_AGENT_KNOWLEDGE } from '../skills/chatAgentKnowledge';
import { getGeneratedMediaFromToolCall, parseChatToolResult, type ChatMessage, type ChatToolCall } from '../model/chatTypes';
import { isChatImageCreationTool } from '../tools/canvasImageApproval';
import { isChatAgentCreationFollowup, isChatAgentCreationRequest } from '../tools/chatToolDefinitions';
import { CREATE_DSH_PLUGIN, isInternalPluginRepair, UNSAVED_PLUGIN_DRAFT } from '../tools/chatPluginDraft';
import { isCanvasRhinoModelingRequest, isRhinoModelingContinuation, isSelectedRhinoBuildRequest, requestsRhinoRefinement, selectsOpenRhinoDocument } from '../../rhino/rhinoRequestIntent';

export const readOnlyRetryTools = new Set([READ_CHAT_ATTACHMENT, SEARCH_CHAT_AGENT_KNOWLEDGE, 'web_search', 'web_fetch', 'search_github_skills', 'inspect_github_skill', 'list_workflows', 'canvas_get_context', 'app_get_context']);
const pluginReadSteps = new Set(['search_tools', 'inspect_drawer_plugin_host', 'inspect_ui_reference', 'read_ui_design_guidance']);
const retryBookkeeping = new Set(['todo_write', 'finish_task']);
const terminalRead = (call: ChatToolCall) => (readOnlyRetryTools.has(call.toolName) || retryBookkeeping.has(call.toolName))
  && ['completed', 'error', 'cancelled'].includes(call.status);

export type AgentCreationRetry = { kind: 'agent-creation'; name: string; draft: Record<string, unknown> };
export type ChatRetryConfirmation = 'upstream' | 'tool-effects' | 'rhino-new-draft';
export type ChatRetryScope = 'regenerate' | 'canvas-image' | 'read-only' | 'agent-creation' | 'plugin-draft' | AgentCreationRetry;
type RetryAction = { kind: 'regenerate' | 'canvas-image'; confirmation?: ChatRetryConfirmation }
  | { kind: 'read-only' | 'plugin-draft' } | AgentCreationRetry;

function canRetryPluginDraft(call: ChatToolCall) {
  if (call.toolName !== CREATE_DSH_PLUGIN) return false;
  if (isInternalPluginRepair(call)) return true;
  const receipt = parseChatToolResult(call.resultJson ?? '') as { saved?: unknown } | null;
  return call.status === 'completed' && receipt?.saved === true;
}

export function getChatRetryAction(message: ChatMessage, desktop: boolean, pluginAuthoring = desktop): RetryAction | undefined {
  if (message.role !== 'assistant' || message.status === 'streaming') return;
  const calls = message.toolCalls;
  if (pluginAuthoring && (message.status === 'completed' || message.status === 'error')
    && calls.some(canRetryPluginDraft) && calls.every(call => terminalRead(call) || canRetryPluginDraft(call)
      || (pluginReadSteps.has(call.toolName) && ['completed', 'error'].includes(call.status)))) return { kind: 'plugin-draft' };
  if (desktop && calls.some(call => readOnlyRetryTools.has(call.toolName)) && calls.every(terminalRead)) return { kind: 'read-only' };
  if (desktop && message.status === 'error') {
    const attempts = calls.filter(call => call.toolName === 'create_agent');
    if (attempts.length && calls.every(call => terminalRead(call) || (call.toolName === 'create_agent' && call.status === 'error'))) {
      const drafts = attempts.map(call => parseChatToolResult(call.argumentsJson) as Record<string, unknown> | null);
      const draft = drafts[drafts.length - 1];
      const name = typeof draft?.name === 'string' ? draft.name.trim() : '';
      // The library already checks this name before creating anything. Restrict
      // recovery to exactly that target, even if the previous save outcome is unknown.
      if (draft && name && name.length <= 80 && typeof draft.description === 'string' && draft.description.trim()
        && typeof draft.instructions === 'string' && draft.instructions.trim()
        && Array.isArray(draft.triggers) && draft.triggers.length && draft.triggers.every(trigger => typeof trigger === 'string' && trigger.trim())
        && drafts.every(prior => typeof prior?.name === 'string'
        && prior.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase())) return { kind: 'agent-creation', name, draft };
    }
  }
  // A delivered, billable operation can outlive a failed reply (e.g. cloud
  // processing succeeded, but saving its output failed). Keep that cost warning
  // separate from an unconfirmed model request.
  const paidOutput = calls.some(call => {
    if (!call.resultJson || terminalRead(call)) return false;
    const receipt = parseChatToolResult(call.resultJson) as Record<string, unknown> | null;
    return Number(receipt?.chargedCredits) > 0
      || ((isChatImageCreationTool(call.toolName) || call.toolName === 'generate_video') && getGeneratedMediaFromToolCall(call).length > 0)
      || (call.toolName === 'create_layered_psd' && /实扣\s*[\d.]+\s*积分/.test(call.resultJson));
  });
  return (message.status !== 'completed' && !paidOutput) || calls.every(terminalRead)
    ? { kind: 'regenerate' } : { kind: 'regenerate', confirmation: 'tool-effects' };
}

const imageRetryReads = new Set(['search_tools', 'get_canvas_selection', 'get_canvas_selected_shapes', 'search_assets', 'inspect_ui_reference', 'read_ui_design_guidance']);
export const canvasImageRetryAllowsTool = (name: string) => isChatImageCreationTool(name) || readOnlyRetryTools.has(name) || imageRetryReads.has(name);

function fullyDeliveredImageCall(call: ChatToolCall) {
  const receipt = parseChatToolResult(call.resultJson) as Record<string, unknown> | null;
  if (call.status !== 'completed' || !receipt || receipt.error || receipt.partial || receipt.incomplete
    || receipt.cancelled || receipt.failed || receipt.ok === false || receipt.confirmationRequired) return false;
  const args = parseChatToolResult(call.argumentsJson) as Record<string, unknown> | null;
  if (!args) return false;
  const images = getGeneratedMediaFromToolCall(call).filter(item => item.type === 'image');
  if (!images.length) return false;
  if (call.toolName === 'batch_image_operation' || call.toolName === 'generate_image_variants') {
    const rows = receipt.results;
    return Array.isArray(rows) && rows.length > 0 && rows.length === receipt.total && rows.length === receipt.succeeded
      && rows.every(row => row?.status === 'completed' && !row.error && row.media?.length === Number(args.outputCountPerImage ?? 1))
      && images.length === rows.length * Number(args.outputCountPerImage ?? 1);
  }
  return images.length === Number(receipt.requestedCount ?? args.count ?? 1);
}

// A native launch failure can leave a pending spawn in this workspace. Only
// offer a new draft for the local, pre-dispatch failure and a standalone brief.
function unconfirmedRhinoLaunch(assistant: ChatMessage, user: ChatMessage) {
  return assistant.status === 'error' && !assistant.dshTurnId && !assistant.toolCalls.length
    && assistant.thinkingSteps?.some(step => step.id === assistant.id + ':thinking:rhino-connection' && step.status === 'error')
    && /^(?:请求未完成[：:]\s*)?RHINO_OUTCOME_UNKNOWN:\s*Rhino 已返回启动回执，但未能确认新实例和空白文档的身份。本轮未派发建模，当前对话不会重复启动。/.test(assistant.content)
    && !selectsOpenRhinoDocument(user.content) && !isRhinoModelingContinuation(user.content) && !requestsRhinoRefinement(user.content)
    && (isCanvasRhinoModelingRequest(user.content) || isSelectedRhinoBuildRequest(user.content));
}

export function getChatRetryContext(history: ChatMessage[], assistant: ChatMessage, desktop: boolean, pluginAuthoring = desktop, canvasImageId?: string) {
  let action = getChatRetryAction(assistant, desktop, pluginAuthoring);
  if (!action) return;
  const index = history.indexOf(assistant);
  if (index < 0) return;
  const preceding = history.slice(0, index);
  const original = [...preceding].reverse().find(message => message.role === 'user' && !message.id.startsWith('chat-user-steering-'));
  if (!original) return;
  const additions: string[] = [];
  for (const message of history.slice(index + 1)) {
    if (!message.id.startsWith('chat-user-steering-')) break;
    additions.push(message.content);
  }
  const isLatest = index + additions.length === history.length - 1;
  const user = additions.length ? { ...original, content: [original.content, ...additions].join('\n') } : original;
  if (desktop && canvasImageId && action.kind === 'regenerate' && assistant.toolCalls.every(call => canvasImageRetryAllowsTool(call.toolName))) {
    const images = assistant.toolCalls.filter(call => isChatImageCreationTool(call.toolName));
    if (images.some(call => getGeneratedMediaFromToolCall(call).some(item => item.type === 'image' && item.id === canvasImageId))) {
      // A retry is a fresh paid request. A visible image alone cannot settle sibling jobs.
      const delivered = assistant.status === 'completed' && images.every(fullyDeliveredImageCall)
        && assistant.toolCalls.every(call => ['completed', 'error', 'cancelled'].includes(call.status));
      action = delivered ? { kind: 'canvas-image' } : { kind: 'canvas-image', confirmation: 'upstream' };
    }
  }
  const requestedAgent = isLatest && (action.kind === 'agent-creation' || action.kind === 'read-only')
    && (isChatAgentCreationRequest(user.content) || isChatAgentCreationFollowup(preceding, user.content));
  if (action.kind === 'agent-creation' && !requestedAgent) action = { kind: 'regenerate' };
  // Replacing a reply deletes its tool rows. Keep the receipts and file links
  // when an earlier attempt may already have changed something.
  const newDraft = desktop && action.kind === 'regenerate' && unconfirmedRhinoLaunch(assistant, user);
  if (newDraft) action = { kind: 'regenerate', confirmation: 'rhino-new-draft' };
  const preserveAttempt = newDraft || (action.kind === 'regenerate' && assistant.toolCalls.some(call =>
    !terminalRead(call) && !pluginReadSteps.has(call.toolName)));
  const replaceFailedReply = action.kind !== 'canvas-image' && !preserveAttempt
    && (assistant.status === 'error' || assistant.content === UNSAVED_PLUGIN_DRAFT);
  return { action, user, requestedAgent, replaceFailedReply, isLatest };
}
