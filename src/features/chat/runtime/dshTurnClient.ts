import { Channel, invoke } from '@tauri-apps/api/core';
import { protectChatProviderRequest } from '../context/chatRequestSize';
import { acknowledgeChatCompletion, friendlyChatRequestError } from './chatStream';
import type { ChatProviderResult } from './chatStream';
import { dshDelegationUsesWallet, isDshDelegationTool, isDshLocalToolGrant } from '../tools/dshDelegation';
import { blenderReviewTool } from '../tools/chatBlender';
import { isParallelDshRead, maxParallelDshReads } from '../tools/dshToolPolicy';
import { isMcpObservationTool, isRhinoViewportTool, nativeFileImageLimit, observationOperations } from '../tools/dshObservationLimits';
import type { RuntimeContextManifest } from '../context/runtimeContextEngine';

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
  /** Host-detected timeout/ambiguous execution; never copied from tool output. */
  outcome?: 'unknown';
  /** Settle a known, unexecuted Native command receipt before stopping the run. */
  stopAfterReceipt?: 'sandbox_environment';
};
export type DshTurnResult = ChatProviderResult & { completionSource?: 'product' };
export type DshTurnOptions = {
  conversationId: string;
  request: DshTurnRequest;
  expectedWalletAccount?: string;
  /** The interrupted native run to check and continue, never a request ID to resend. */
  autoResumeRunId?: string;
  /** Automatic continuations are checked again against the native exit clock. */
  autoResumeAutomatic?: boolean;
  /** Only foreground/background chats with a durable resume marker opt in. */
  preserveOnExit?: boolean;
  /** Native sha256(subject) from budget admission; distinct from the automation raw subject. */
  expectedContextAccountKey?: string;
  planning?: { active: boolean; goal: string };
  /** Source provenance stays outside the wallet request and never grants permissions. */
  /** Activation hint only. The full, permission-filtered catalog stays in the local worker. */
  initialTools?: string[];
  contextManifest?: RuntimeContextManifest;
  /** Only for canvas references already prepared by the product. The wire byte limit still applies. */
  preservePreparedMessages?: boolean;
  /** Abort on unmount. A tool that has already started must observe this signal itself. */
  signal?: AbortSignal;
  /** Resolve only after accepting/persisting this receipt; reject if unmounted before doing so.
   * Only the bridge acks it, including a successful write that crossed cancellation. */
  onRound: (result: ChatProviderResult, round: number, continuing?: boolean) => Promise<void> | void;
  /** Native has durably closed a failed or unknown attempt. This does not acknowledge a wallet receipt. */
  onProviderRetry?: (round: number, nextProviderRequestId: string, code?: 'CHAT_REFERENCE_MISSING' | 'AGENT_INPUT_LIMIT') => Promise<void> | void;
  onSteeringReady?: () => void;
  onSteering?: (ids: string[], round: number) => Promise<void> | void;
  onTool: (call: DshToolCall) => Promise<DshToolResult>;
  /** A live host restriction (e.g. an offline supplement) may narrow the original offer. */
  isToolEnabled?: (name: string) => boolean;
  onChildRound?: (call: DshToolCall, childName: string, result: ChatProviderResult) => Promise<void>;
  onLocalToolReceipt?: (call: DshToolCall, output: string, isError: boolean) => Promise<void>;
  onSkippedTool?: (call: DshToolCall, reason: 'prior_unknown' | 'resource_blocked') => Promise<void>;
};

const MiB = 1024 * 1024;
const MAX_REQUEST_BYTES = 32 * MiB;
const MAX_CONTEXT_MANIFEST_BYTES = 2 * MiB;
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
const MAX_DOCUMENT_IMAGES = 64;
const MAX_DOCUMENT_IMAGE_BYTES = 24 * 1024 * 1024;
// Match the Rust viewport_tool capabilities at the IPC boundary (the MCP capture alias is internal).
const isBlenderReview = (name: string) => name === blenderReviewTool.function.name;
const MAX_RECEIVED_BYTES = 64 * MiB;
const NATIVE_SILENCE_CHECK_MS = 5 * 60_000;
const FINAL_RECEIPT_GRACE_MS = 10_000;
const ERROR_RECEIPT_GRACE_MS = 1_000;
const LOCAL_IPC_TIMEOUT_MS = 15_000;
const timedOut = Symbol('DSH local IPC timeout');
const activeRequests = new Set<string>();
const encoder = new TextEncoder();
const noop = () => {};
const protocolError = (detail: string) => new Error(`DSH turn: ${detail}`);
const abortError = () => new DOMException('DSH turn cancelled', 'AbortError');
export class DshPageDetached extends Error {
  constructor() { super('Desktop page detached'); this.name = 'AbortError'; }
}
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
  const document = observationOperations.has(toolName);
  const mcp = isMcpObservationTool(toolName);
  const sourceInput = toolName === 'read_image' ? args?.file_path : args?.input;
  if (!Array.isArray(value) || value.length > (mcp ? 20 : document ? nativeFileImageLimit(toolName) : 2)) throw protocolError('invalid observation images');
  if (!value.length) return;
  const desktop = toolName === 'desktop_control';
  const blender = isBlenderReview(toolName);
  const forma = toolName === 'create_forma_model';
  if (isError || (!desktop && !blender && !forma && !document && !mcp && !isRhinoViewportTool(toolName))) {
    throw protocolError('observation images require a successful host observation');
  }
  const matches = record(output) && output.cancelled !== true && (desktop
    ? output.source === 'desktop' && typeof output.appId === 'string' && typeof output.windowId === 'string'
      && output.screenshotCount === 1 && value.length === 1 && !('screenshotImage' in output)
    : mcp ? output.source === 'mcp' && output.nativeTool === toolName && output.imageCount === value.length
      && output.isError !== true && output.reusedCompletedReceipt !== true && !('transientMcpImages' in output)
    : document ? output.source === 'dsh-native' && output.nativeTool === toolName
      && output.operation === observationOperations.get(toolName) && (output.operation !== 'image_view' || value.length === 1)
      && output.imageCount === value.length && typeof sourceInput === 'string' && output.sourceInput === sourceInput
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
    : mcp ? 'observation images do not match a fresh MCP receipt'
    : document ? 'observation images do not match the native document render receipt'
    : forma ? 'observation image does not match a Forma build receipt'
    : blender ? 'observation images do not match a Blender render receipt' : 'observation images do not match a fresh viewport receipt');
  const images: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const uri: unknown = value[i];
    if (typeof uri !== 'string' || uri.length > MAX_OBSERVATION_URI_BYTES) throw protocolError('invalid observation image size');
    const header = /^data:image\/(png|jpeg|webp);base64,/.exec(uri);
    if (!header || ((forma || mcp) && header[1] !== 'png')) throw protocolError('invalid observation image type');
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

// Pixels travel only on the transient observation channel. Keep the textual receipt
// usable even if a model lacks vision or this turn's image budget has been reached.
export function splitMcpObservation(name: string, raw: unknown, budget: { supported: boolean; count: number; bytes: number }) {
  if (!isMcpObservationTool(name) || !record(raw) || !('transientMcpImages' in raw)) return;
  const { transientMcpImages, ...receipt } = raw;
  const images = observationImages(transientMcpImages, name, false, receipt);
  const bytes = images?.reduce((sum, uri) => sum + uri.length, 0) ?? 0;
  if (!images?.length || !budget.supported || budget.count + images.length > MAX_DOCUMENT_IMAGES || budget.bytes + bytes > MAX_DOCUMENT_IMAGE_BYTES) {
    return { receipt: { ...receipt, imageCount: 0, imageNotice: !budget.supported
      ? '当前模型不支持图像输入，仅返回文字。' : '当前图像为空或超出本轮图像预算，仅返回文字。' }, images: undefined };
  }
  budget.count += images.length;
  budget.bytes += bytes;
  return { receipt, images };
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

// Incremental SHA-256 keeps typed provenance hashing from duplicating every image into a
// second concatenated byte stream. Native uses the same typed-json-v1 encoding below.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotate = (value: number, bits: number) => value >>> bits | value << 32 - bits;
class ContextSha256 {
  private readonly state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  private readonly buffer = new Uint8Array(64);
  private readonly words = new Uint32Array(64);
  private used = 0;
  private bytes = 0;
  private block(input: Uint8Array) {
    const w = this.words, view = new DataView(input.buffer, input.byteOffset, 64);
    for (let n = 0; n < 16; n++) w[n] = view.getUint32(n * 4, false);
    for (let n = 16; n < 64; n++) {
      const a = w[n - 15], b = w[n - 2];
      w[n] = (w[n - 16] + (rotate(a, 7) ^ rotate(a, 18) ^ a >>> 3) + w[n - 7] + (rotate(b, 17) ^ rotate(b, 19) ^ b >>> 10)) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = this.state;
    for (let n = 0; n < 64; n++) {
      const t1 = (h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + (e & f ^ ~e & g) + SHA256_K[n] + w[n]) >>> 0;
      const t2 = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + (a & b ^ a & c ^ b & c)) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    const next = [a, b, c, d, e, f, g, h];
    for (let n = 0; n < 8; n++) this.state[n] = (this.state[n] + next[n]) >>> 0;
  }
  update(input: Uint8Array) {
    this.bytes += input.length;
    let offset = 0;
    if (this.used) {
      const size = Math.min(64 - this.used, input.length);
      this.buffer.set(input.subarray(0, size), this.used); this.used += size; offset = size;
      if (this.used === 64) { this.block(this.buffer); this.used = 0; }
    }
    for (; offset + 64 <= input.length; offset += 64) this.block(input.subarray(offset, offset + 64));
    if (offset < input.length) { this.buffer.set(input.subarray(offset), 0); this.used = input.length - offset; }
  }
  finish() {
    const padding = new Uint8Array(this.used < 56 ? 64 - this.used : 128 - this.used);
    padding[0] = 0x80;
    const view = new DataView(padding.buffer);
    view.setUint32(padding.length - 8, Math.floor(this.bytes / 0x20000000), false);
    view.setUint32(padding.length - 4, this.bytes * 8 >>> 0, false);
    this.update(padding);
    return [...this.state].map(value => value.toString(16).padStart(8, '0')).join('');
  }
}

/** Stable across JS and Rust: JSON semantics, UTF-8 key order, tagged f64/count/string bytes. */
export function hashDshContextValue(input: unknown) {
  let value: unknown;
  try { value = JSON.parse(JSON.stringify(input)); } catch { throw protocolError('invalid context hash input'); }
  const digest = new ContextSha256();
  let nodes = 0;
  const prefix = (tag: string, count?: number) => {
    const bytes = new Uint8Array(count === undefined ? 1 : 5); bytes[0] = tag.charCodeAt(0);
    if (count !== undefined) {
      if (count > 0xffffffff) throw protocolError('context hash count exceeds its bound');
      new DataView(bytes.buffer).setUint32(1, count, false);
    }
    digest.update(bytes);
  };
  const string = (bytes: Uint8Array) => { prefix('s', bytes.length); digest.update(bytes); };
  const walk = (item: unknown, depth: number) => {
    if (++nodes > 1_000_000 || depth > 64) throw protocolError('context hash structure exceeds its bound');
    if (item === null) prefix('n');
    else if (typeof item === 'boolean') prefix(item ? 't' : 'f');
    else if (typeof item === 'number') {
      const bytes = new Uint8Array(9); bytes[0] = 100;
      new DataView(bytes.buffer).setFloat64(1, item === 0 ? 0 : item, false); digest.update(bytes);
    } else if (typeof item === 'string') string(encoder.encode(item));
    else if (Array.isArray(item)) { prefix('a', item.length); for (const child of item) walk(child, depth + 1); }
    else if (record(item)) {
      const keys = Object.keys(item).map(key => ({ key, bytes: encoder.encode(key) })).sort((a, b) => {
        for (let n = 0; n < Math.min(a.bytes.length, b.bytes.length); n++) if (a.bytes[n] !== b.bytes[n]) return a.bytes[n] - b.bytes[n];
        return a.bytes.length - b.bytes.length;
      });
      prefix('o', keys.length);
      for (const key of keys) { string(key.bytes); walk(item[key.key], depth + 1); }
    } else throw protocolError('invalid context hash value');
  };
  walk(value, 0);
  return digest.finish();
}

function contextProvenance(initial: RuntimeContextManifest, original: unknown, protectedMessages: unknown, imagesRemoved: boolean) {
  const copy: unknown = JSON.parse(wireJson(initial, MAX_CONTEXT_MANIFEST_BYTES, 'context manifest').text);
  if (!record(copy) || copy.version !== 1 || typeof copy.revision !== 'string' || !/^[a-f0-9]{64}$/.test(copy.revision)
    || !record(copy.budget) || !Array.isArray(copy.sources) || !record(copy.compression)) throw protocolError('invalid context manifest');
  const initialMessagesHash = hashDshContextValue(original), protectedMessagesHash = hashDshContextValue(protectedMessages);
  const changed = initialMessagesHash !== protectedMessagesHash;
  if (changed && !imagesRemoved) throw protocolError('context changed without image protection');
  return JSON.parse(wireJson({ version: 1, hashAlgorithm: 'typed-json-v1', initial: copy, initialMessagesHash, protectedMessagesHash,
    protection: changed ? 'inline-image-protection' : 'unchanged' }, MAX_CONTEXT_MANIFEST_BYTES, 'context manifest').text) as Record<string, unknown>;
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

/** Same bounded identity derivation as Native provider_id, including long roots. */
function nativeProviderId(root: string, round: number) {
  if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(root) || root.includes('.dsh-r')) throw protocolError('invalid provider retry root');
  if (round === 1) return root;
  return scopedProviderId(root, `.dsh-r${round}`);
}

function scopedProviderId(root: string, suffix: string) {
  if (root.length + suffix.length <= 128) return root + suffix;
  const digest = new ContextSha256(); digest.update(encoder.encode(root));
  const hash = digest.finish();
  return `${root.slice(0, 128 - 1 - hash.length - suffix.length)}~${hash}${suffix}`;
}

/** Only a native round receipt can authorize a product tool. Worker requests and the invoke return cannot. */
class RoundReceipts {
  // An explicit empty slot is a durable Native unknown closeout, never a model receipt.
  private readonly rounds: Array<ChatProviderResult | undefined> = [];
  private readonly providerIds = new Set<string>();
  private readonly calls = new Map<string, DshToolCall>();
  private readonly claimed = new Set<string>();
  private readonly sent = new Set<string>();
  private finishReply?: DshTurnResult;
  private steeringAfterFinish?: object;
  private localDone = false;
  private readonly continuedRounds = new Set<number>();
  private appliedSteeringRound = 0;
  private providerRetries = 0;
  private readonly retryTaskIds = new Set<string>();

  observeSteering(frame: object) {
    // Arrival order matters: a frame queued before dispatch cannot revoke a later reply.
    if (this.finishReply) this.steeringAfterFinish ??= frame;
  }

  noteSteering(round: number, frame: object) {
    if (round === this.appliedSteeringRound) throw protocolError('duplicate steering receipt');
    if (this.finishReply) {
      // Native can replace a dispatched finish_task with pending_steering before
      // local_done. Retire only that provisional reply, keeping all paid receipts.
      if (this.steeringAfterFinish !== frame || this.localDone || round !== this.nextRound) {
        throw protocolError('invalid steering after finish_task');
      }
      this.finishReply = undefined;
      this.steeringAfterFinish = undefined;
    }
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

  checkProviderRetryBoundary() {
    const previous = this.rounds[this.rounds.length - 1];
    if (this.finishReply || this.terminal || previous?.toolCalls.some(call => !this.sent.has(call.id))) {
      throw protocolError('invalid provider retry before prior settlement');
    }
  }

  checkProviderRetry(round: unknown, retry: unknown) {
    this.checkProviderRetryBoundary();
    if (round !== this.nextRound || !record(retry)
      || Object.keys(retry).length !== 6
      || !['source', 'code', 'providerRequestId', 'taskId', 'queries', 'retry'].every(key => Object.prototype.hasOwnProperty.call(retry, key))
      || retry.source !== 'dsh-native'
      || !((retry.code === 'UPSTREAM_RESULT_UNKNOWN' && retry.queries === 6)
        || (retry.code === 'AGENT_INPUT_LIMIT' && retry.queries === 1 && retry.retry === 1)
        || (retry.code === 'CHAT_REFERENCE_MISSING' && retry.queries === 1 && retry.retry === 1))
      || retry.providerRequestId !== nativeProviderId(this.requestId, this.nextRound)
      || !id(retry.taskId) || encoder.encode(retry.taskId).length > 256 || this.retryTaskIds.has(retry.taskId)
      || retry.retry !== this.providerRetries + 1 || this.providerRetries >= 5) {
      throw protocolError('invalid provider retry');
    }
    return { taskId: retry.taskId, code: retry.code };
  }

  acceptProviderRetry(round: number, retry: unknown) {
    const proof = this.checkProviderRetry(round, retry);
    this.providerIds.add(nativeProviderId(this.requestId, round));
    this.retryTaskIds.add(proof.taskId);
    this.providerRetries++;
    this.rounds.push(undefined);
    return proof.code;
  }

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
    this.providerRetries = 0;
    this.retryTaskIds.clear();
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
    if (call.name === 'finish_task' && this.rounds[round - 1]?.toolCalls.some(c => c.id !== call.callId && !this.sent.has(c.id))) {
      throw protocolError('finish_task before preceding tool replies');
    }
    this.claimed.add(call.callId);
    return { ...call };
  }

  dispatch(round: number, callId: string, output: unknown, isError: boolean) {
    const result = this.rounds[round - 1];
    if (!result) throw protocolError('tool dispatch has no accepted round');
    this.sent.add(callId);
    const { requestId, toolCalls } = result;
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
export async function runDshTurn({ conversationId, request, expectedWalletAccount, autoResumeRunId, autoResumeAutomatic, preserveOnExit, expectedContextAccountKey, planning, initialTools, contextManifest, preservePreparedMessages, signal, onRound, onProviderRetry, onSteeringReady, onSteering, onTool, isToolEnabled, onChildRound, onLocalToolReceipt, onSkippedTool }: DshTurnOptions): Promise<DshTurnResult> {
  if (autoResumeRunId && (!expectedWalletAccount || expectedWalletAccount !== expectedContextAccountKey || autoResumeRunId === request.requestId)) {
    throw new Error('无法确认中断任务的账户或请求编号，本次未继续。');
  }
  if (signal?.aborted) throw abortError();
  if (expectedContextAccountKey !== undefined && !/^[a-f0-9]{64}$/.test(expectedContextAccountKey)) throw protocolError('invalid context account binding');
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
  const protectedRequest = usageContext === 'canvas_text_agent' && preservePreparedMessages === true
    ? { messages: request.messages, stats: { removedInlineImages: 0 } } : protectChatProviderRequest(request);
  const messages = protectedRequest.messages;
  const payload: DshTurnRequest = JSON.parse(wireJson({ requestId, model, messages, tools, usageContext,
    stream: request.stream !== false, toolChoice, reasoningEffort }, MAX_REQUEST_BYTES, 'request').text);
  const provenance = contextManifest === undefined ? undefined
    : contextProvenance(contextManifest, request.messages, payload.messages, protectedRequest.stats.removedInlineImages > 0);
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
  const childSteps = new Map<string, { name: string; step: number; continuing: boolean }>();
  const childProviderIds = new Set<string>();
  const events = new Channel<unknown>();
  let nativeTurn: Promise<unknown> | undefined;
  activeRequests.add(requestId);
  try {
    return await new Promise<DshTurnResult>((resolve, reject) => {
      let closed = false, submitted = false, draining = false;
      let receivedBytes = 0, outputBytes = 0;
      let imageCount = 0, imageBytes = 0;
      let documentImageCount = 0, documentImageBytes = 0;
      let mcpImageCount = 0, mcpImageBytes = 0;
      let rhinoImageCount = 0;
      let accepting = false;
      let returned: DshTurnResult | undefined;
      let nativeFailure: Error | undefined;
      let stopTools!: () => void;
      const toolsStopped = new Promise<void>(done => { stopTools = done; });
      let grace: ReturnType<typeof setTimeout> | undefined;
      const queue: unknown[] = [];
      const inFlightTools = new Map<string, Promise<void>>();
      let activeToolCallbacks = 0;
      const abort = () => fail(abortError());
      const detach = () => preserveOnExit ? fail(new DshPageDetached(), false) : abort();
      // A quiet provider, a tool or a pending approval can outlive a long turn.
      // Check the local owner only after silence. A probe must never start a model call.
      let ownerTimer: ReturnType<typeof setTimeout> | undefined;
      function watchOwner() {
        clearTimeout(ownerTimer);
        if (closed || returned || nativeFailure) return;
        const timer = ownerTimer = setTimeout(async () => {
          if (closed || returned || nativeFailure) return;
          const active = await waitForLocalIpc(invoke<boolean>('desktop_dsh_turn_active', scope)).catch(() => false);
          if (ownerTimer !== timer || closed || returned || nativeFailure) return;
          if (active === true) watchOwner();
          else fail(new Error('无法确认本轮执行进程仍在运行。请先检查任务记录，避免重复提交。'));
        }, NATIVE_SILENCE_CHECK_MS);
      }
      function close() {
        closed = true;
        stopTools();
        clearTimeout(ownerTimer);
        clearTimeout(grace);
        queue.length = 0;
        events.onmessage = noop; // Tauri unregisters its Channel callback on native channel drop.
        signal?.removeEventListener('abort', abort);
        if (typeof window !== 'undefined') window.removeEventListener('pagehide', detach);
      }
      function fail(error: unknown, cancel = true) {
        if (closed) return;
        close();
        reject(error instanceof Error ? error : friendlyChatRequestError(error));
        if (cancel && submitted && !nativeFailure) void invoke('desktop_dsh_cancel', scope).catch(noop);
      }
      function finish() {
        if (closed || draining || inFlightTools.size) return;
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
      async function executeTool(call: DshToolCall, round: number) {
          activeToolCallbacks++;
          try {
          const { callId, name, arguments: originalArgs } = call;
          const reply = await Promise.race([onTool(structuredClone(call)), toolsStopped]);
          if (closed || nativeFailure) return;
          if (returned) throw protocolError('native completed before tool reply');
          if (!record(reply)) throw protocolError('invalid tool reply');
          const { output, isError, outcome, stopAfterReceipt } = reply;
          if (outcome !== undefined && (outcome !== 'unknown' || !isError)) throw protocolError('invalid tool outcome');
          if (typeof isError !== 'boolean') throw protocolError('invalid tool reply');
          if (stopAfterReceipt !== undefined && (stopAfterReceipt !== 'sandbox_environment'
            || name !== 'run_command' || !isError || outcome !== undefined)) throw protocolError('invalid stop-after-receipt');
          const json = wireJson(output, Math.min(MAX_OUTPUT_BYTES, MAX_TURN_OUTPUT_BYTES - outputBytes), 'tool output');
          const wireOutput: unknown = JSON.parse(json.text);
          if (isDshDelegationTool(name) && !isError) {
            if (!onLocalToolReceipt || !isDshLocalToolGrant(wireOutput) || reply.observationImages
              || (dshDelegationUsesWallet(name) && !onChildRound)) throw protocolError('invalid local tool grant');
            grantedLocalCalls.set(callId, call);
          }
          const images = observationImages(reply.observationImages, name, isError, wireOutput,
            name === 'create_forma_model' || observationOperations.has(name) ? JSON.parse(originalArgs) : undefined);
          if (images) {
            if (isRhinoViewportTool(name) && offered.has('rhino_assess_reference_view')) {
              rhinoImageCount += images.length;
              if (rhinoImageCount > MAX_RHINO_VIEWPORT_IMAGES) throw protocolError('turn exceeds observation image budget');
            } else if (isMcpObservationTool(name)) {
              mcpImageCount += images.length;
              mcpImageBytes += images.reduce((size, uri) => size + uri.length, 0);
              if (mcpImageCount > MAX_DOCUMENT_IMAGES || mcpImageBytes > MAX_DOCUMENT_IMAGE_BYTES) {
                throw protocolError('turn exceeds MCP observation image budget');
              }
            } else if (observationOperations.has(name)) {
              documentImageCount += images.length;
              documentImageBytes += images.reduce((size, uri) => size + uri.length, 0);
              if (documentImageCount > MAX_DOCUMENT_IMAGES || documentImageBytes > MAX_DOCUMENT_IMAGE_BYTES) {
                throw protocolError('turn exceeds document observation image budget');
              }
            } else {
              imageCount += images.length;
              imageBytes += images.reduce((size, uri) => size + uri.length, 0);
              const limit = isRhinoViewportTool(name) || isBlenderReview(name) ? 8 : 4;
              if (imageCount > limit || imageBytes > MAX_TURN_OBSERVATION_BYTES) throw protocolError('turn exceeds observation image budget');
            }
          }
          if (closed) return;
          outputBytes += json.bytes;
          receipts.dispatch(round, callId, wireOutput, isError);
          const handoff = invoke('desktop_dsh_tool_result', { ...scope, round, callId, output: wireOutput, isError,
            ...(images && { observationImages: images }), ...(outcome && { outcome }), ...(stopAfterReceipt && { stopAfterReceipt }) });
          if (await waitForLocalIpc(Promise.race([handoff, toolsStopped])) === timedOut) {
            throw protocolError('tool reply timed out; outcome unknown, not retried');
          }
          } finally { activeToolCallbacks--; }
      }
      function checkProviderRetry(frame: Record<string, unknown>) {
        if (Object.keys(frame).some(key => !['type', 'requestId', 'conversationId', 'round', 'retry'].includes(key))
          || activeToolCallbacks || inFlightTools.size || grantedLocalCalls.size) throw protocolError('invalid provider retry during tool execution');
        receipts.checkProviderRetryBoundary();
      }
      let steeringReady = false;
      async function receive(frame: unknown) {
        if (!record(frame) || 'observationImages' in frame || frame.requestId !== requestId || ('conversationId' in frame && frame.conversationId !== conversationId)
          || typeof frame.round !== 'number' || !Number.isSafeInteger(frame.round) || frame.round < 1) {
          throw protocolError('invalid event scope or round');
        }
        const round = frame.round;
        if (frame.type === 'steering_ready') {
          if (round !== 1 || usageContext !== 'chat') throw protocolError('invalid steering readiness');
          if (steeringReady) return;
          if (receipts.nextRound !== 1) throw protocolError('late steering readiness');
          steeringReady = true;
          onSteeringReady?.();
        } else if (frame.type === 'provider_retry') {
          checkProviderRetry(frame);
          const code = receipts.acceptProviderRetry(round, frame.retry);
          const nextId = nativeProviderId(requestId, round + 1);
          if (code === 'CHAT_REFERENCE_MISSING' || code === 'AGENT_INPUT_LIMIT') await onProviderRetry?.(round, nextId, code);
          else await onProviderRetry?.(round, nextId);
        } else if (frame.type === 'round') {
          if (inFlightTools.size) await Promise.all(inFlightTools.values());
          if (closed) return;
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
          if (!onSteering || round !== receipts.nextRound || receipts.terminal || returned?.completionSource === 'product' || !Array.isArray(ids)
            || !ids.length || ids.length > 12 || !ids.every(id) || new Set(ids).size !== ids.length) {
            throw protocolError('invalid steering receipt');
          }
          receipts.noteSteering(round, frame);
          await onSteering(ids, round);
        } else if (frame.type === 'child_round' || frame.type === 'local_tool') {
          if (typeof frame.callId !== 'string') throw protocolError('invalid local tool receipt ID');
          const call = grantedLocalCalls.get(frame.callId);
          if (!call || call.round !== round) throw protocolError('ungranted local tool receipt');
          if (frame.type === 'child_round') {
            const team = call.name === 'delegate_team';
            if (!onChildRound || !dshDelegationUsesWallet(call.name)
              || typeof frame.childName !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(frame.childName)) throw protocolError('invalid child round');
            const result = providerResult(frame.result, `第 ${round} 轮子任务回执`);
            const suffix = result.requestId.match(team ? /\.dsh-r-team-[1-9][0-9]*-[1-6](?:-s([2-5]))?$/ : /\.dsh-r-child-(?:[1-9]|[12][0-9]|3[0-2])$/);
            const key = JSON.stringify([call.callId, team ? frame.childName : '']);
            const previous = childSteps.get(key);
            const step = (previous?.step ?? 0) + 1;
            if (!suffix || childProviderIds.has(result.requestId) || scopedProviderId(requestId, suffix[0]) !== result.requestId
              || (previous && (!previous.continuing || previous.name !== frame.childName)) || step > 5
              || (team && Number(suffix[1] ?? '1') !== step)) {
              throw protocolError('unexpected or reused child provider receipt ID');
            }
            childSteps.set(key, { name: frame.childName, step, continuing: result.toolCalls.length > 0 });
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
        } else if (frame.type === 'tool_skipped') {
          if (frame.reason !== 'prior_unknown' && frame.reason !== 'resource_blocked') throw protocolError('invalid skipped tool');
          const call = receipts.claim(round, frame);
          if (!call) return;
          const output = { notDispatched: true, reason: frame.reason };
          await onSkippedTool?.(structuredClone(call), frame.reason);
          receipts.dispatch(round, call.callId, output, true);
        } else if (frame.type === 'tool') {
          if (nativeFailure) return; // Only already-settled receipts can be drained after native failure.
          const call = receipts.claim(round, frame);
          if (!call) return;
          if (returned) throw protocolError('tool request after native completion');
          if ('parallel' in frame && typeof frame.parallel !== 'boolean') throw protocolError('invalid tool concurrency');
          if (frame.parallel === true) {
            if (!isParallelDshRead(call.name)) throw protocolError('unapproved concurrent tool');
            // Native can receive a reply and grant the next read before that reply IPC's
            // promise resolves here. Wait for capacity instead of rejecting a valid grant.
            if (inFlightTools.size >= maxParallelDshReads) await Promise.race(inFlightTools.values());
            if (closed) return;
            const running = executeTool(call, round).catch(error => fail(error)).finally(() => {
              inFlightTools.delete(call.callId); finish();
            });
            inFlightTools.set(call.callId, running);
          } else {
            if (inFlightTools.size) await Promise.all(inFlightTools.values());
            if (!closed) await executeTool(call, round);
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
          if (record(packet) && packet.type === 'provider_retry') checkProviderRetry(packet);
          if (record(packet) && packet.type === 'steering') receipts.observeSteering(packet);
          watchOwner();
          queue.push(packet);
          if (!draining) void drain();
        } catch (error) { fail(error); }
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (typeof window !== 'undefined') window.addEventListener('pagehide', detach, { once: true });
      if (signal?.aborted) return abort();
      submitted = true;
      watchOwner();
      nativeTurn = invoke<unknown>('desktop_dsh_turn', { conversationId, request: payload, events, ...(expectedWalletAccount && { expectedWalletAccount }),
        ...(autoResumeRunId && { autoResumeRunId }),
        ...(autoResumeRunId && autoResumeAutomatic && { autoResumeAutomatic: true }),
        ...(expectedContextAccountKey && { expectedContextAccountKey }), ...(planning && { planning }), ...(initialTools !== undefined && { initialTools }), ...(provenance && { contextManifest: provenance }) });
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
        // persisted must finish first. Without a receipt there is no ACK.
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
