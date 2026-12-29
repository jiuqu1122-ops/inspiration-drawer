import { invoke } from '@tauri-apps/api/core';
import { protectChatProviderRequest } from '../context/chatRequestSize';
import type { AgentModelUsageContext } from './agentModelResolution';

export type ChatProviderToolCall = { id: string; name: string; arguments: string };
export type ChatProviderResult = {
  requestId: string;
  content: string;
  reasoning?: string;
  toolCalls: ChatProviderToolCall[];
  finishReason?: string;
  usage?: Record<string, unknown>;
};

export type ChatStreamEventKind =
  | 'content_delta'
  | 'reasoning_delta'
  | 'tool_call_delta'
  | 'tool_started'
  | 'tool_completed'
  | 'status'
  | 'usage'
  | 'completed'
  | 'error';

export type ChatStreamEvent = {
  requestId: string;
  kind: ChatStreamEventKind;
  delta?: string;
  toolCallId?: string;
  argumentsDelta?: string;
  toolName?: string;
  toolIndex?: number;
  toolStatus?: string;
  stage?: string;
  status?: string;
  progress?: number;
  retryAttempt?: number;
  retryLimit?: number;
  usage?: Record<string, unknown>;
  error?: string;
  timestamp?: number;
};

const positiveInteger = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;

export function reconnectLabel({ retryAttempt, retryLimit }: ChatStreamEvent) {
  if (!retryAttempt || (retryLimit && retryAttempt > retryLimit)) return '正在重新连接';
  return retryLimit ? `正在重新连接 · ${retryAttempt}/${retryLimit}` : `正在重新连接 · 第 ${retryAttempt} 次`;
}

export function submissionReconnectFailure(error: unknown) {
  const message = error instanceof Error ? error.message : error;
  if (message === '已尝试重新连接 5 次，后台仍未收到本次请求。网络恢复后可继续。'
    || message === '已尝试重新连接 5 次，暂时无法确认后台是否收到本次请求。') return message;
}

export const normalizeChatStreamEvent = (payload: unknown): ChatStreamEvent | null => {
  if (!payload || typeof payload !== 'object') return null;
  const value = payload as Record<string, unknown>;
  const requestId = String(value.requestId || '').trim();
  if (!requestId) return null;
  const rawKind = String(value.kind || '').trim();
  const kind = rawKind === 'delta' ? 'content_delta' : rawKind;
  const supported = new Set<ChatStreamEventKind>([
    'content_delta',
    'reasoning_delta',
    'tool_call_delta',
    'tool_started',
    'tool_completed',
    'status',
    'usage',
    'completed',
    'error',
  ]);
  if (!supported.has(kind as ChatStreamEventKind)) return null;
  const toolCall = value.toolCall && typeof value.toolCall === 'object'
    ? value.toolCall as Record<string, unknown>
    : {};
  return {
    requestId,
    kind: kind as ChatStreamEventKind,
    delta: typeof value.delta === 'string' ? value.delta : undefined,
    argumentsDelta: typeof toolCall.argumentsDelta === 'string' ? toolCall.argumentsDelta : undefined,
    toolCallId: String(value.toolCallId || toolCall.id || '').trim() || undefined,
    toolName: String(value.toolName || toolCall.name || '').trim() || undefined,
    toolIndex: Number.isFinite(Number(value.toolIndex ?? toolCall.index))
      ? Number(value.toolIndex ?? toolCall.index)
      : undefined,
    toolStatus: String(value.toolStatus || '').trim() || undefined,
    stage: String(value.stage || '').trim() || undefined,
    status: String(value.status || '').trim() || undefined,
    retryAttempt: positiveInteger(value.retryAttempt),
    retryLimit: positiveInteger(value.retryLimit),
    progress: Number.isFinite(Number(value.progress)) ? Number(value.progress) : undefined,
    usage: value.usage && typeof value.usage === 'object'
      ? value.usage as Record<string, unknown>
      : undefined,
    error: String(value.error || value.message || '').trim() || undefined,
    timestamp: Number.isFinite(Number(value.timestamp)) ? Number(value.timestamp) : undefined,
  };
};

export const isChatStreamEventForRequest = (
  event: ChatStreamEvent,
  activeRequestId: string,
) => isChatRequestIdCurrent(activeRequestId, event.requestId);

export const isChatRequestIdCurrent = (
  activeRequestId: string | undefined,
  expectedRequestId: string,
) => Boolean(activeRequestId) && activeRequestId === expectedRequestId;

const creditsDenied = '积分不足，本次对话已停止。请充值后再继续。';
const creditsUnsettled = '积分不足，本次对话已停止。充值后将自动结算原请求，请勿重复提交。';
const partialReply = '模型回复中断，未自动重试。本次模型请求未扣除积分。';
const inputLimit = '本次输入超过模型可用的上下文长度。请压缩上下文或减少附件后再试。本次模型请求未扣除积分。';
const outputLimit = '模型用完输出额度，未生成可用答复。可降低推理强度或分步生成。本次模型请求未扣除积分。';

export function tokenLimitNotice(error: unknown) {
  const text = String(error instanceof Error ? error.message : error || '').trim().replace(/^Error:\s*/i, '');
  if (text === inputLimit || /^AGENT_INPUT_LIMIT(?:[：:]|$)/.test(text)) return inputLimit;
  if (text === outputLimit || /^AGENT_OUTPUT_LIMIT(?:[：:]|$)/.test(text)) return outputLimit;
}

export function partialResponseNotice(error: unknown) {
  const text = String(error instanceof Error ? error.message : error || '').trim().replace(/^Error:\s*/i, '');
  if (text === partialReply || /^UPSTREAM_PARTIAL_RESPONSE(?:[：:]|$)/.test(text)) return partialReply;
}

// Native returns wallet-owned codes for SSE, a code + detail for polling,
// and a fixed HTTP envelope on admission. Provider quota text is not proof.
export function walletCreditNotice(error: unknown) {
  const text = String(error instanceof Error ? error.message : error || '').trim().replace(/^Error:\s*/i, '');
  if (text === creditsUnsettled || /^INSUFFICIENT_CREDITS_PENDING(?:[：:]|$)/i.test(text)) return creditsUnsettled;
  if (text === creditsDenied || /^INSUFFICIENT_CREDITS(?:[：:]|$)/i.test(text)
    || /^提交后台任务 HTTP 402(?: Payment Required)?[：:]\s*INSUFFICIENT_CREDITS$/i.test(text)) return creditsDenied;
}

export const walletStopNotice = (error: unknown) => walletCreditNotice(error) ?? tokenLimitNotice(error) ?? partialResponseNotice(error);

export const friendlyChatRequestError = (error: unknown) => {
  const notice = walletStopNotice(error);
  if (notice) return new Error(notice);
  const text = String(error instanceof Error ? error.message : error || '');
  if (/\b413\b|payload too large|content too large|request entity too large/i.test(text)) {
    console.error('Chat provider rejected an oversized request:', text);
    return new Error('发送内容过大，请减少附件数量或稍后重试。');
  }
  return error instanceof Error ? error : new Error(text || 'Chat 请求失败');
};

export const CHAT_MODEL_BUSY = '模型繁忙';

export const isUpstreamUnavailableChatError = (error: unknown) => {
  const text = String(error instanceof Error ? error.message : error || '');
  return /UPSTREAM_UNAVAILABLE|Agent 渠道请求失败|上游.{0,24}(?:超时|不可用|失败)|upstream.{0,24}(?:timed?\s*out|timeout|unavailable|failed)/i.test(text);
};

export const isChatModelBusyError = (error: unknown) => {
  const text = String(error instanceof Error ? error.message : error || '');
  return !partialResponseNotice(error) && !/\bUPSTREAM_RESULT_UNKNOWN\b/i.test(text) && (isUpstreamUnavailableChatError(text)
    || /模型繁忙|UPSTREAM_INVALID_RESPONSE|MODEL_ROUTE_NOT_AVAILABLE|provider_(?:request_failed|unavailable|stream_interrupted|invalid_response)/i.test(text));
};

// Translate recorded transport facts without exposing the provider's private routing details.
export function publicModelFailure(error: unknown) {
  const notice = walletStopNotice(error);
  if (notice) return notice;
  const raw = String(error instanceof Error ? error.message : error || '');
  // Wallet may wrap a parameter refusal in its own HTTP error. Only surface
  // the confirmed parameter category and status, never the route or raw body.
  const rejection = /\bHTTP\s+(400|422|502)\[REASONING_EFFORT_REJECTED\]/i.exec(raw);
  if (rejection) return '模型服务拒绝了所选的推理强度（HTTP ' + rejection[1] + '）。未自动降档，可尝试其他档位。';
  const code = /\bHTTP(?:\/[\d.]+)?[\s:]+([45]\d{2})\b/i.exec(raw)?.[1];
  if (code === '413') return '模型服务拒绝了过大的请求（HTTP 413）。';
  if (code === '429') return '模型服务限制了请求频率或额度（HTTP 429）。';
  if (code === '401' || code === '403') return '模型服务未授权这次请求（HTTP ' + code + '）。';
  if (code === '408' || code === '504' || /timeout|timed\s*out|超时/i.test(raw)) return '等待模型服务响应超时。';
  if (code) return '模型服务返回 HTTP ' + code + '，本次请求没有取得可用回复。';
  if (/invalid[_ ](?:provider receipt|response)|UPSTREAM_INVALID_RESPONSE/i.test(raw)) return '模型回复未通过格式校验，无法继续执行。';
  if (/MODEL_ROUTE_NOT_AVAILABLE/i.test(raw)) return '所选模型目前没有可用渠道。';
  if (/stream_interrupted/i.test(raw)) return '模型回复传输中断，未收到完整内容。';
  if (raw.trim() === CHAT_MODEL_BUSY) return CHAT_MODEL_BUSY;
  return '模型服务未返回可用回复，服务端没有提供更具体的原因。';
}

export const isRecoverableChatRequestError = (error: unknown) => {
  const text = String(error instanceof Error ? error.message : error || '');
  if (walletStopNotice(error) || submissionReconnectFailure(error)) return false;
  if (/MODEL_FALLBACK_EXHAUSTED/i.test(text)) return false;
  if (isUpstreamUnavailableChatError(text)) return false;
  if (/\b(?:400|401|403|413)\b|unauthori[sz]ed|forbidden|invalid api|payload too large|content too large|余额|配额|quota/i.test(text)) {
    return false;
  }
  return /timed?\s*out|timeout|network|connection|connect|socket|dns|reset|closed|broken pipe|\b(?:429|500|502|503|504|524)\b|后台任务查询|响应.*解析|网络|连接|超时|断开|暂时无法/i.test(text);
};

export const acknowledgeChatCompletion = async (requestId: string) => {
  try {
    await invoke('agent_ack_wallet_task', { requestId });
  } catch (error) {
    console.warn('确认 Chat 后台任务结果失败，将保留任务用于恢复:', error);
  }
};

type ChatCompletionInput = {
  requestId: string;
  messages: Array<Record<string, unknown>>;
  tools: Array<Record<string, unknown>>;
  toolChoice?: string | Record<string, unknown>;
  model?: string;
  stream?: boolean;
  usageContext?: AgentModelUsageContext;
  /** Stale account guard used by CMF, never part of the provider payload. */
  expectedAccountKey?: string;
  /** A cancelled request must not be submitted again during network recovery. */
  signal?: AbortSignal;
  /** Canvas consumers acknowledge only after the usable result is written back. */
  acknowledgeResult?: boolean;
  /** Preserve references already prepared by a dedicated canvas input pipeline. */
  preservePreparedMessages?: boolean;
};

const requestProviderCompletion = (input: ChatCompletionInput, conversationId?: string) => {
  const messages = input.preservePreparedMessages ? input.messages : protectChatProviderRequest({
    messages: input.messages,
    tools: input.tools,
    model: input.model,
  }).messages;
  const invokeRequest = async () => {
    input.signal?.throwIfAborted();
    const request = {
      requestId: input.requestId,
      messages,
      tools: input.tools,
      toolChoice: input.toolChoice,
      model: input.model,
      stream: input.stream !== false,
      usageContext: input.usageContext,
    };
    return conversationId !== undefined
      ? invoke<ChatProviderResult>('desktop_harness_chat', { conversationId, request })
      : invoke<ChatProviderResult>('agent_openai_chat', {
        request, ...(input.expectedAccountKey && { expectedAccountKey: input.expectedAccountKey }),
      });
  };
  const requestWithRecovery = invokeRequest().catch(async error => {
    input.signal?.throwIfAborted();
    const friendly = friendlyChatRequestError(error);
    if (!isRecoverableChatRequestError(friendly)) throw friendly;
    // The backend requestId is idempotent. Reusing it lets Rust resume a
    // persisted task whose submission response or polling connection was lost.
    try {
      return await invokeRequest();
    } catch (retryError) {
      throw friendlyChatRequestError(retryError);
    }
  });
  return requestWithRecovery.then(async result => {
    // Keep a completed wallet task resumable until its result crossed the IPC
    // boundary successfully. Acknowledgement is intentionally best-effort for
    // non-wallet providers and must never hide an already received answer.
    if (input.acknowledgeResult !== false) await acknowledgeChatCompletion(input.requestId);
    return result;
  });
};

export const requestChatCompletion = (input: ChatCompletionInput) => requestProviderCompletion(input);

export const requestHarnessCompletion = (conversationId: string, input: ChatCompletionInput) =>
  requestProviderCompletion(input, conversationId);

export const cancelChatCompletion = (requestId: string) => invoke('agent_cancel_openai', { requestId });
