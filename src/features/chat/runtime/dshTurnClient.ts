import { Channel, invoke } from '@tauri-apps/api/core';
import { protectChatProviderRequest } from '../context/chatRequestSize';
import { acknowledgeChatCompletion, friendlyChatRequestError } from './chatStream';
import type { ChatProviderResult } from './chatStream';
import { dshDelegationUsesWallet, isDshDelegationTool, isDshLocalToolGrant } from '../tools/dshDelegation';
import { blenderReviewTool } from '../tools/chatBlender';

export type DshTurnRequest = {
  requestId: string;
  messages: Array<Record<string, unknown>>;
  model?: string;
  tools: Array<Record<string, unknown>>;
  usageContext: 'chat' | 'system_internal' | 'canvas_text_agent' | 'prompt_optimization';
  stream?: boolean;
  toolChoice?: string | Record<string, unknown>;
  reasoningEffort?: string;
};

// Raised only by the trusted permission callback after saving the user decision.
export class DshPermissionChanged extends Error {}

export type DshToolCall = { callId: string; name: string; arguments: string; round: number };
export type DshToolResult = {
  output: unknown;
  isError: boolean;
  /** Fresh, transient images from the trusted product callback, separate from stored tool output. */
  observationImages?: string[];
};
export type DshTurnResult = ChatProviderResult & { completionSource?: 'product' };
export type DshTurnOptions = {
  conversationId: string;
  request: DshTurnRequest;
  expectedWalletAccount?: string;
  /** Only for canvas references already prepared by the product. The wire byte limit still applies. */
  preservePreparedMessages?: boolean;
  /** Abort on unmount. A tool that has already started must observe this signal itself. */
  signal?: AbortSignal;
  /** Resolve only after accepting/persisting this receipt; reject if unmounted before doing so.
   * Only the bridge acks it, including a successful write that crossed cancellation. */
  onRound: (result: ChatProviderResult, round: number, continuing?: boolean) => Promise<void> | void;
  onSteering?: (ids: string[], round: number) => Promise<void> | void;
  onTool: (call: DshToolCall) => Promise<DshToolResult>;
  /** A live host restriction (e.g. an offline supplement) may narrow the original offer. */
  isToolEnabled?: (name: string) => boolean;
  onChildRound?: (call: DshToolCall, childName: string, result: ChatProviderResult) => Promise<void>;
  onLocalToolReceipt?: (call: DshToolCall, output: string, isError: boolean) => Promise<void>;
};

const MiB = 1024 * 1024;
const MAX_REQUEST_BYTES = 32 * MiB;
// Native DSH limits (dsh_turn.rs); the Channel envelope is outside the measured receipt.
const MAX_FRAME_BYTES = 4 * MiB;
const MAX_RECEIPT_BYTES = MAX_FRAME_BYTES - 512;
const MAX_OUTPUT_BYTES = MiB;
const MAX_TURN_OUTPUT_BYTES = 8 * MiB;
const MAX_ARGUMENT_BYTES = MiB / 2;
const MAX_FINISH_SUMMARY_BYTES = 32 * 1024;
const MAX_OBSERVATION_URI_BYTES = 3_300_000;
const MAX_TURN_OBSERVATION_BYTES = 8_000_000;
// Initial model plus fifteen refinements, with two possible captures of two views per revision.
const MAX_RHINO_VIEWPORT_IMAGES = 16 * 2 * 2;
// Match the Rust viewport_tool capabilities at the IPC boundary (the MCP capture alias is internal).
const viewportTools = new Set(['rhino_review_viewport', 'rhino_native_get_viewport_image']);
const isBlenderReview = (name: string) => name === blenderReviewTool.function.name;
const MAX_RECEIVED_BYTES = 64 * MiB;
const TURN_TIMEOUT_MS = 60 * 60_000;
const FINAL_RECEIPT_GRACE_MS = 10_000;
const ERROR_RECEIPT_GRACE_MS = 1_000;
const LOCAL_IPC_TIMEOUT_MS = 15_000;
const timedOut = Symbol('DSH local IPC timeout');
const activeRequests = new Set<string>();
const encoder = new TextEncoder();
const noop = () => {};
const protocolError = (detail: string) => new Error(`DSH turn: ${detail}`);
const abortError = () => new DOMException('DSH turn cancelled', 'AbortError');
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value && !/\p{Cc}/u.test(value);

export async function submitDshSteering(conversationId: string, requestId: string, messageId: string, text: string, parts?: unknown[]) {
  if (!activeRequests.has(requestId)) return false;
  await invoke('desktop_dsh_steer', { conversationId, requestId, messageId, text, ...(parts ? { parts } : {}) });
  return true;
}

/** Same single-field, visible UTF-8 summary accepted by the native finish_task protocol. */
function finishSummary(value: unknown): value is { summary: string } {
  return record(value) && Object.keys(value).length === 1 && typeof value.summary === 'string'
    && /[^\p{White_Space}\u200B-\u200D\u2060\uFEFF]/u.test(value.summary) && encoder.encode(value.summary).length <= MAX_FINISH_SUMMARY_BYTES;
}

export function observationImages(value: unknown, toolName: string, isError: boolean, output: unknown, args?: Record<string, unknown>) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 2) throw protocolError('invalid observation images');
  if (!value.length) return;
  const desktop = toolName === 'desktop_control';
  const blender = isBlenderReview(toolName);
  const forma = toolName === 'create_forma_model';
  if (isError || (!desktop && !blender && !forma && !viewportTools.has(toolName))) {
    throw protocolError('observation images require a successful Rhino, Blender, Forma or desktop observation');
  }
  const matches = record(output) && output.cancelled !== true && (desktop
    ? output.source === 'desktop' && typeof output.appId === 'string' && typeof output.windowId === 'string'
      && output.screenshotCount === 1 && value.length === 1 && !('screenshotImage' in output)
    : forma ? output.source === 'forma-model' && output.operation === 'build' && output.reusedCompletedReceipt !== true
      && id(output.modelId) && args?.operation === 'build' && (args.modelId === undefined
        ? args.expectedRevision === undefined && output.revision === 1
        : args.modelId === output.modelId && Number.isSafeInteger(args.expectedRevision) && Number(args.expectedRevision) > 0
          && output.revision === Number(args.expectedRevision) + 1)
      && output.imageCount === 1 && value.length === 1
    : blender ? output.source === 'blender-render' && output.imageCount === value.length
      && Array.isArray(output.names) && output.names.length === value.length && output.names.every(name => typeof name === 'string')
    : output.source === 'rhino' && typeof output.documentId === 'number' && Number.isSafeInteger(output.documentId)
      && output.documentId >= 0 && output.viewportImageCount === value.length
      && output.reusedCompletedReceipt !== true && !('transientRhinoImages' in output));
  if (!matches) throw protocolError(desktop ? 'observation images do not match a fresh screenshot receipt'
    : forma ? 'observation image does not match a Forma build receipt'
    : blender ? 'observation images do not match a Blender render receipt' : 'observation images do not match a fresh viewport receipt');
  const images: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const uri: unknown = value[i];
    if (typeof uri !== 'string' || uri.length > MAX_OBSERVATION_URI_BYTES) throw protocolError('invalid observation image size');
    const header = /^data:image\/(png|jpeg|webp);base64,/.exec(uri);
    if (!header || (forma && header[1] !== 'png')) throw protocolError('invalid observation image type');
    const base64 = uri.slice(header[0].length);
    if (!base64.length || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      throw protocolError('invalid observation image base64');
    }
    if (base64.endsWith('=') && btoa(atob(base64.slice(-4))) !== base64.slice(-4)) throw protocolError('invalid observation image padding');
    const prefix = atob(base64.slice(0, 16));
    const matches = header[1] === 'png' ? prefix.startsWith('\x89PNG\r\n\x1a\n')
      : header[1] === 'jpeg' ? prefix.startsWith('\xff\xd8\xff') : prefix.startsWith('RIFF') && prefix.slice(8, 12) === 'WEBP';
    if (!matches) throw protocolError('observation image signature does not match its type');
    images.push(uri);
  }
  return images;
}

/** Measure the actual UTF-8 JSON, not the number of JS characters. Keep the measured snapshot for transport. */
function wireJson(value: unknown, limit: number, label: string) {
  const text = JSON.stringify(value);
  if (text === undefined) throw protocolError(`${label} is not JSON`);
  // A quick lower bound avoids allocating another very large buffer for an oversized value.
  const bytes = text.length > limit ? text.length : encoder.encode(text).length;
  if (bytes > limit) throw protocolError(`${label} exceeds the IPC limit`);
  return { text, bytes };
}

// Neither kind of control command may be retried after losing its IPC response.
function waitForLocalIpc<T>(operation: Promise<T>): Promise<T | typeof timedOut> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<typeof timedOut>(done => { timer = setTimeout(() => done(timedOut), LOCAL_IPC_TIMEOUT_MS); });
  return Promise.race([operation, limit]).finally(() => clearTimeout(timer));
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  if (!record(a) || !record(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.prototype.hasOwnProperty.call(b, k) && sameJson(a[k], b[k]));
}

function providerResult(value: unknown, stage: string): ChatProviderResult {
  const invalid = (detail: string) => protocolError(`${stage}：${detail}`);
  if (!record(value)) throw invalid('模型回执格式异常（缺少回执对象）');
  if (value.completionSource != null || 'observationImages' in value) throw invalid('模型回执包含保留字段');
  if (!id(value.requestId)) throw invalid('模型回执的请求标识无效');
  if (typeof value.content !== 'string') throw invalid('模型回执的正文字段格式异常');
  if (!Array.isArray(value.toolCalls)) throw invalid('模型回执的工具调用列表格式异常');
  if (value.reasoning != null && typeof value.reasoning !== 'string') throw invalid('模型回执的推理摘要格式异常');
  if (value.finishReason != null && typeof value.finishReason !== 'string') throw invalid('模型回执的结束原因格式异常');
  if (value.usage != null && !record(value.usage)) throw invalid('模型回执的用量字段格式异常');
  return {
    requestId: value.requestId, content: value.content,
    // serde serializes absent Option fields as null. Keep the existing ChatProviderResult API.
    ...(value.reasoning != null && { reasoning: value.reasoning }),
    ...(value.finishReason != null && { finishReason: value.finishReason }),
    ...(value.usage != null && { usage: value.usage }),
    toolCalls: value.toolCalls.map((call, index) => {
      if (!record(call) || typeof call.id !== 'string' || typeof call.name !== 'string' || typeof call.arguments !== 'string') {
        throw invalid(`工具调用列表的第 ${index + 1} 项格式异常`);
      }
      return { id: call.id, name: call.name, arguments: call.arguments };
    }),
  };
}

/** Only a native round receipt can authorize a product tool. Worker requests and the invoke return cannot. */
class RoundReceipts {
  private readonly rounds: ChatProviderResult[] = [];
  private readonly providerIds = new Set<string>();
  private readonly calls = new Map<string, DshToolCall>();
  private readonly claimed = new Set<string>();
  private readonly sent = new Set<string>();
  private finishReply?: DshTurnResult;
  private localDone = false;
  private readonly continuedRounds = new Set<number>();
  private appliedSteeringRound = 0;

  noteSteering(round: number) {
    if (round === this.appliedSteeringRound) throw protocolError('duplicate steering receipt');
    this.appliedSteeringRound = round;
  }

  constructor(private readonly requestId: string, private readonly offered: Set<string>,
    private readonly isToolEnabled?: (name: string) => boolean) {}

  private checkOffer(name: string) {
    if (this.offered.has(name) && (!this.isToolEnabled || this.isToolEnabled(name))) return;
    const label = /^[A-Za-z0-9_.:-]{1,128}$/u.test(name) ? `（${name}）` : '';
    throw new Error(`模型请求了本轮未提供的工具${label}，本批工具没有执行。`);
  }

  get terminal(): DshTurnResult | undefined {
    if (this.localDone) return this.finishReply;
    const last = this.rounds[this.rounds.length - 1];
    return last?.toolCalls.length === 0 && !this.continuedRounds.has(this.rounds.length) ? last : undefined;
  }

  get nextRound() { return this.rounds.length + 1; }

  accept(round: number, value: unknown, continuing: boolean) {
    const result = providerResult(value, `第 ${round} 轮模型回执`);
    const existing = this.rounds[round - 1];
    if (existing) {
      if (continuing !== this.continuedRounds.has(round) || !sameJson(existing, result)) throw protocolError('conflicting duplicate round receipt');
      return; // Exact retransmission: do not persist or ack twice.
    }
    const prev = this.rounds[this.rounds.length - 1];
    if (this.finishReply || round !== this.rounds.length + 1 || this.terminal || prev?.toolCalls.some(call => !this.sent.has(call.id))) {
      throw protocolError('round out of sequence or missing tool result');
    }
    if ((round === 1 && result.requestId !== this.requestId) || this.providerIds.has(result.requestId)) {
      throw protocolError('unexpected or reused provider receipt ID');
    }
    if (this.continuedRounds.has(round - 1) && this.appliedSteeringRound !== round) throw protocolError('missing steering receipt');
    if (continuing) {
      if (result.toolCalls.length) throw protocolError('invalid steering continuation');
      this.continuedRounds.add(round);
    }
    this.rounds.push(result);
    this.providerIds.add(result.requestId);
    return result;
  }

  authorizeCalls(round: number, result: ChatProviderResult) {
    // Rust emits the actual settlement *before* checking whether the worker can continue.
    // A rejected tool does not invalidate that model receipt, but it must never run.
    if (!result.toolCalls.length) return;
    const last = result.toolCalls[result.toolCalls.length - 1];
    if (result.finishReason !== undefined && !['stop', 'tool_calls', 'completed'].includes(result.finishReason)) {
      throw protocolError('invalid tool round');
    }
    for (const call of result.toolCalls) {
      if (!id(call.id) || this.calls.has(call.id)) throw protocolError('invalid or reused call ID in receipt');
      this.checkOffer(call.name);
      if (call.arguments.length > MAX_ARGUMENT_BYTES || encoder.encode(call.arguments).length > MAX_ARGUMENT_BYTES) {
        throw protocolError('tool arguments exceed the IPC limit');
      }
      let args: unknown;
      try { args = JSON.parse(call.arguments); } catch { throw protocolError('invalid tool arguments'); }
      if (!record(args)) throw protocolError('invalid tool arguments');
      if (call.name === 'finish_task' && (call !== last || !finishSummary(args))) throw protocolError('invalid finish_task');
      this.calls.set(call.id, { round, callId: call.id, name: call.name, arguments: call.arguments });
    }
  }

  claim(round: number, frame: Record<string, unknown>): DshToolCall | undefined {
    const call = typeof frame.callId === 'string' && this.calls.get(frame.callId);
    if (!call || call.round !== round || call.name !== frame.name || call.arguments !== frame.arguments) throw protocolError('tool does not match its round receipt');
    if (this.claimed.has(call.callId)) return; // Never replay an effect or retry a possibly accepted reply.
    if (round !== this.rounds.length) throw protocolError('stale tool round');
    if (this.isToolEnabled && !this.isToolEnabled(call.name)) throw protocolError('会话权限已更改，工具调用已停止。');
    if (call.name === 'finish_task' && this.rounds[round - 1].toolCalls.some(c => c.id !== call.callId && !this.sent.has(c.id))) {
      throw protocolError('finish_task before preceding tool replies');
    }
    this.claimed.add(call.callId);
    return { ...call };
  }

  dispatch(round: number, callId: string, output: unknown, isError: boolean) {
    this.sent.add(callId);
    const { requestId, toolCalls } = this.rounds[round - 1];
    const last = toolCalls[toolCalls.length - 1];
    if (last.name === 'finish_task' && last.id === callId && !isError) {
      if (!finishSummary(output)) throw protocolError('invalid finish_task output');
      this.finishReply = { requestId, completionSource: 'product', content: output.summary, toolCalls: [] };
    }
  }

  checkLocalDone(round: unknown, summary: unknown) {
    if (round !== this.rounds.length || !this.finishReply || this.finishReply.content !== summary) {
      throw protocolError('local_done does not match the dispatched finish_task reply');
    }
  }

  confirmLocalDone(round: number, summary: unknown) {
    this.checkLocalDone(round, summary);
    this.localDone = true;
  }

  readReturn(value: unknown): DshTurnResult {
    if (!record(value) || value.completionSource !== 'product') return providerResult(value, '本轮结束回执');
    const expected = this.finishReply;
    if (!expected || !sameJson(value, expected)) throw protocolError('invalid product completion');
    return expected;
  }
}

/** One native turn, no model selection, provider fallback, or retry of uncertain IPC. */
export async function runDshTurn({ conversationId, request, expectedWalletAccount, preservePreparedMessages, signal, onRound, onSteering, onTool, isToolEnabled, onChildRound, onLocalToolReceipt }: DshTurnOptions): Promise<DshTurnResult> {
  if (signal?.aborted) throw abortError();
  const { requestId, model, tools, usageContext, toolChoice, reasoningEffort } = request;
  const toolFree = usageContext === 'canvas_text_agent' || usageContext === 'prompt_optimization';
  if (!id(conversationId) || !id(requestId) || (!toolFree && usageContext !== 'chat' && usageContext !== 'system_internal')) throw protocolError('invalid turn scope');
  if (!Array.isArray(request.messages) || !request.messages.length || request.messages.length > 200) {
    throw protocolError('invalid message count：请求需要 1 至 200 条消息。');
  }
  const localCatalog = usageContext === 'chat' && Array.isArray(tools)
    && tools.some(tool => record(tool) && record(tool.function) && tool.function.name === 'search_tools');
  if (!Array.isArray(tools) || (!localCatalog && tools.length > 100) || (toolFree && tools.length !== 0)) {
    throw protocolError('invalid tool count：' + (toolFree ? '此请求需要使用无工具模式。' : '单次请求最多可提交 100 项工具定义。'));
  }
  if (activeRequests.has(requestId)) throw protocolError('request is already active');
  const messages = usageContext === 'canvas_text_agent' && preservePreparedMessages === true
    ? request.messages : protectChatProviderRequest(request).messages;
  const payload: DshTurnRequest = JSON.parse(wireJson({ requestId, model, messages, tools, usageContext,
    stream: request.stream !== false, toolChoice, reasoningEffort }, MAX_REQUEST_BYTES, 'request').text);
  const offered = new Set<string>();
  for (const tool of payload.tools) {
    if (!record(tool) || tool.type !== 'function' || !record(tool.function) || !id(tool.function.name)
      || !/^[A-Za-z0-9_.:-]{1,128}$/.test(tool.function.name) || offered.has(tool.function.name)
      || (tool.function.name === 'finish_task' && usageContext !== 'chat')) {
      throw protocolError('invalid or duplicate offered tool');
    }
    offered.add(tool.function.name);
  }
  // Native sends this initial frame to turn-worker (16 MiB). Report oversized Rhino reference
  // groups before IPC; subsequent native rounds independently check wallet history and viewport bytes.
  if (offered.has('rhino_assess_reference_view')) {
    const start = { type: 'start', requestId, sessionId: conversationId, model, messages, tools };
    if (encoder.encode(JSON.stringify(start)).byteLength > 16 * MiB) {
      throw new Error('参考图与上下文合计超过 Rhino 评审首轮载荷上限（16 MiB），本轮未发送。请压缩原图或分批发送。');
    }
  }
  const scope = { conversationId, requestId };
  const receipts = new RoundReceipts(requestId, offered, isToolEnabled);
  const grantedLocalCalls = new Map<string, DshToolCall>();
  const childCallIds = new Set<string>();
  const childProviderIds = new Set<string>();
  const events = new Channel<unknown>();
  let nativeTurn: Promise<unknown> | undefined;
  activeRequests.add(requestId);
  try {
    return await new Promise<DshTurnResult>((resolve, reject) => {
      let closed = false, submitted = false, draining = false;
      let receivedBytes = 0, outputBytes = 0;
      let imageCount = 0, imageBytes = 0;
      let rhinoImageCount = 0;
      let accepting = false;
      let returned: DshTurnResult | undefined;
      let nativeFailure: Error | undefined;
      let stopTools!: () => void;
      const toolsStopped = new Promise<void>(done => { stopTools = done; });
      let grace: ReturnType<typeof setTimeout> | undefined;
      const queue: unknown[] = [];
      const abort = () => fail(abortError());
      const deadline = setTimeout(() => fail(new Error('本轮已达到 60 分钟运行上限。')), TURN_TIMEOUT_MS);
      function close() {
        closed = true;
        stopTools();
        clearTimeout(deadline);
        clearTimeout(grace);
        queue.length = 0;
        events.onmessage = noop; // Tauri unregisters its Channel callback on native channel drop.
        signal?.removeEventListener('abort', abort);
        if (typeof window !== 'undefined') window.removeEventListener('pagehide', abort);
      }
      function fail(error: unknown, cancel = true) {
        if (closed) return;
        close();
        reject(error instanceof Error ? error : friendlyChatRequestError(error));
        if (cancel && submitted && !nativeFailure) void invoke('desktop_dsh_cancel', scope).catch(noop);
      }
      function finish() {
        if (closed || draining) return;
        const terminal = receipts.terminal;
        if (nativeFailure) {
          if (terminal) fail(nativeFailure, false);
          return;
        }
        if (!returned) {
          if (terminal?.completionSource === 'product') grace ??= setTimeout(() => fail(protocolError('missing product completion')), FINAL_RECEIPT_GRACE_MS);
          return;
        }
        if (!terminal) {
          // A large Channel message can arrive *after* the separate command response.
          grace ??= setTimeout(() => fail(protocolError('missing final round receipt')), FINAL_RECEIPT_GRACE_MS);
        } else if (!sameJson(terminal, returned)) {
          fail(protocolError('final result does not match its round receipt'));
        } else {
          close();
          resolve(terminal);
        }
      }
      async function receive(frame: unknown) {
        if (!record(frame) || 'observationImages' in frame || frame.requestId !== requestId || ('conversationId' in frame && frame.conversationId !== conversationId)
          || typeof frame.round !== 'number' || !Number.isSafeInteger(frame.round) || frame.round < 1) {
          throw protocolError('invalid event scope or round');
        }
        const round = frame.round;
        if (frame.type === 'round') {
          if (grantedLocalCalls.size) throw protocolError('round arrived before local tool settlement');
          const continuing = frame.continueWithSteering === true;
          if ('continueWithSteering' in frame && (!continuing || !onSteering)) throw protocolError('invalid steering continuation');
          const result = receipts.accept(round, frame.result, continuing);
          if (!result) return;
          if (receipts.terminal && !nativeFailure) clearTimeout(grace);
          accepting = true;
          try {
            // This is the sole DSH wallet ACK site. Only a successful consumer write counts,
            // even if cancellation crossed that write. Never ack from a tool, guess or final return.
            if (continuing) await onRound(structuredClone(result), round, true);
            else await onRound(structuredClone(result), round);
            if (await waitForLocalIpc(acknowledgeChatCompletion(result.requestId)) === timedOut) {
              // This is journal cleanup, not a second billable request. Do not hide an accepted answer.
              console.warn('DSH wallet acknowledgment timed out; outcome unknown, not retried.');
            }
          } finally { accepting = false; }
          if (closed) return;
          if (nativeFailure) return fail(nativeFailure, false);
          if (returned && !continuing && !sameJson(result, returned)) throw protocolError('final result does not match its round receipt');
          receipts.authorizeCalls(round, result);
        } else if (frame.type === 'steering') {
          const ids = frame.ids;
          if (!onSteering || round !== receipts.nextRound || receipts.terminal || !Array.isArray(ids)
            || !ids.length || ids.length > 12 || !ids.every(id) || new Set(ids).size !== ids.length) {
            throw protocolError('invalid steering receipt');
          }
          receipts.noteSteering(round);
          await onSteering(ids, round);
        } else if (frame.type === 'child_round' || frame.type === 'local_tool') {
          if (typeof frame.callId !== 'string') throw protocolError('invalid local tool receipt ID');
          const call = grantedLocalCalls.get(frame.callId);
          if (!call || call.round !== round) throw protocolError('ungranted local tool receipt');
          if (frame.type === 'child_round') {
            const team = call.name === 'delegate_team';
            if (!onChildRound || !dshDelegationUsesWallet(call.name) || (!team && childCallIds.has(call.callId))
              || typeof frame.childName !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(frame.childName)) throw protocolError('invalid child round');
            const result = providerResult(frame.result, `第 ${round} 轮子任务回执`);
            const suffix = team ? /\.dsh-r-team-[1-9][0-9]*-[1-6]$/ : /\.dsh-r-child-[1-9][0-9]*$/;
            if (childProviderIds.has(result.requestId) || result.requestId === requestId || !suffix.test(result.requestId)) {
              throw protocolError('unexpected or reused child provider receipt ID');
            }
            childCallIds.add(call.callId);
            childProviderIds.add(result.requestId);
            accepting = true;
            try {
              await onChildRound(call, frame.childName, structuredClone(result));
              await waitForLocalIpc(acknowledgeChatCompletion(result.requestId));
            } finally { accepting = false; }
          } else {
            if (!onLocalToolReceipt || typeof frame.isError !== 'boolean' || typeof frame.output !== 'string'
              || (!frame.isError && dshDelegationUsesWallet(call.name) && !childCallIds.has(call.callId))) {
              throw protocolError('invalid local tool result');
            }
            wireJson(frame.output, MAX_OUTPUT_BYTES, 'local tool output');
            grantedLocalCalls.delete(call.callId);
            await onLocalToolReceipt(call, frame.output, frame.isError);
          }
        } else if (frame.type === 'local_done') {
          if (Object.keys(frame).some(k => !['type', 'requestId', 'conversationId', 'round', 'summary'].includes(k))) throw protocolError('invalid local_done');
          receipts.confirmLocalDone(round, frame.summary);
        } else if (frame.type === 'tool') {
          if (nativeFailure) return; // Only already-settled receipts can be drained after native failure.
          const call = receipts.claim(round, frame);
          if (!call) return;
          if (returned) throw protocolError('tool request after native completion');
          const { callId, name, arguments: originalArgs } = call;
          const reply = await Promise.race([onTool(call), toolsStopped]);
          if (closed || nativeFailure) return;
          if (returned) throw protocolError('native completed before tool reply');
          if (!record(reply)) throw protocolError('invalid tool reply');
          const { output, isError } = reply;
          if (typeof isError !== 'boolean') throw protocolError('invalid tool reply');
          const json = wireJson(output, Math.min(MAX_OUTPUT_BYTES, MAX_TURN_OUTPUT_BYTES - outputBytes), 'tool output');
          const wireOutput: unknown = JSON.parse(json.text);
          if (isDshDelegationTool(name) && !isError) {
            if (!onLocalToolReceipt || !isDshLocalToolGrant(wireOutput) || reply.observationImages
              || (dshDelegationUsesWallet(name) && !onChildRound)) throw protocolError('invalid local tool grant');
            grantedLocalCalls.set(callId, call);
          }
          const images = observationImages(reply.observationImages, name, isError, wireOutput,
            name === 'create_forma_model' ? JSON.parse(originalArgs) : undefined);
          if (images) {
            if (viewportTools.has(name) && offered.has('rhino_assess_reference_view')) {
              rhinoImageCount += images.length;
              if (rhinoImageCount > MAX_RHINO_VIEWPORT_IMAGES) throw protocolError('turn exceeds observation image budget');
            } else {
              imageCount += images.length;
              imageBytes += images.reduce((size, uri) => size + uri.length, 0);
              const limit = viewportTools.has(name) || isBlenderReview(name) ? 8 : 4;
              if (imageCount > limit || imageBytes > MAX_TURN_OBSERVATION_BYTES) throw protocolError('turn exceeds observation image budget');
            }
          }
          if (closed) return;
          outputBytes += json.bytes;
          receipts.dispatch(round, callId, wireOutput, isError);
          const handoff = invoke('desktop_dsh_tool_result', { ...scope, round, callId, output: wireOutput, isError,
            ...(images && { observationImages: images }) });
          if (await waitForLocalIpc(Promise.race([handoff, toolsStopped])) === timedOut) {
            throw protocolError('tool reply timed out; outcome unknown, not retried');
          }
        } else throw protocolError('unknown event type');
      }
      async function drain() {
        draining = true;
        try {
          // Events can arrive while receive is awaiting persistence or a tool reply.
          // Use a cursor so draining a burst does not repeatedly shift the remaining frames.
          for (let i = 0; !closed && i < queue.length; i++) {
            const frame = queue[i];
            queue[i] = undefined;
            await receive(frame);
          }
          queue.length = 0;
          draining = false;
          finish();
        } catch (error) { fail(error); }
      }
      events.onmessage = value => {
        if (closed) return;
        try {
          const frame = wireJson(value, MAX_FRAME_BYTES, 'event');
          receivedBytes += frame.bytes;
          if (receivedBytes > MAX_RECEIVED_BYTES) throw protocolError('turn exceeds channel byte budget');
          const packet: unknown = JSON.parse(frame.text);
          // A forged early marker must not become valid while waiting behind an async tool callback.
          if (record(packet) && packet.type === 'local_done') receipts.checkLocalDone(packet.round, packet.summary);
          queue.push(packet);
          if (!draining) void drain();
        } catch (error) { fail(error); }
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (typeof window !== 'undefined') window.addEventListener('pagehide', abort, { once: true });
      if (signal?.aborted) return abort();
      submitted = true;
      nativeTurn = invoke<unknown>('desktop_dsh_turn', { conversationId, request: payload, events, ...(expectedWalletAccount && { expectedWalletAccount }) });
      void nativeTurn.then(value => {
        if (closed) return;
        returned = receipts.readReturn(JSON.parse(wireJson(value, MAX_RECEIPT_BYTES, 'final result').text));
        if (returned.completionSource !== 'product') stopTools();
        if (returned.toolCalls.length) throw protocolError('native completion still requests tools');
        finish();
      }, error => {
        if (closed) return;
        // A worker/validation failure can race a real, already-settled Channel receipt.
        // Stop all effects now. Allow a bounded delivery window; a receipt already being
        // persisted finishes under the turn deadline. Without a receipt there is no ACK.
        nativeFailure = friendlyChatRequestError(error);
        stopTools();
        clearTimeout(grace);
        grace = setTimeout(() => { if (!accepting) fail(nativeFailure, false); }, ERROR_RECEIPT_GRACE_MS);
        finish();
      }).catch(error => fail(error));
    });
  } catch (error) {
    // The native host admits only one request per conversation. Wait for cancellation
    // to release its lease before the new permission-scoped request starts.
    if (error instanceof DshPermissionChanged && nativeTurn &&
        await waitForLocalIpc(nativeTurn.catch(noop)) === timedOut) throw protocolError('切换权限后等待旧请求结束超时');
    throw error;
  } finally {
    activeRequests.delete(requestId);
  }
}
