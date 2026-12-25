import { explicitFileDelivery, isPlainFilename, MAX_DELIVERY_PLAN_NAMES as MAX_MANIFEST } from '../model/chatRequestedFileDelivery';
import { presentPathRejected } from '../model/chatFailureReason';
import { getGeneratedFilesFromToolCall, getPublishedVideoFiles, isDocumentPreview, isStoredFilePath,
  isSuccessfulFileResult, receiptName, type ChatGeneratedFile, type ChatToolCall } from '../model/chatTypes';

// The identity of a local delivery is its output, not the name of its writer.
// Paid tools are accounted for, but never made eligible for automatic execution here.
const localWriters = new Set(['create_file', 'create_svg', 'create_ui_prototype', 'animate_ui_prototype']);
export const isLocalFileWriter = (name: string) => localWriters.has(name);
export const MAX_LOCAL_FILE_OUTPUTS = 12;
export const MAX_FILE_ATTEMPTS_PER_TARGET = 2;
type Args = Record<string, unknown>;
export type DeliveryCall = Pick<ChatToolCall, 'id' | 'toolName' | 'argumentsJson' | 'status' | 'resultJson'> & { messageId?: string };

function parse(raw?: string | null): Args {
  try {
    const value = JSON.parse(raw || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
const base = (v: unknown) => typeof v === 'string' ? v.split(/[\\/]/).pop()?.trim() || '' : '';
const key = (s: string) => s.toLowerCase();
export function deliveryTarget(name: string, args: Args) {
  const input = base(args.fileName || (args.prototype as { name?: unknown } | null)?.name);
  const file = [...input.replace(/[<>:"|?*]/g, '_').replace(/\p{Cc}/gu, '')].slice(0, 96).join('').replace(/^\.+|\.+$/g, '').trim();
  if (!file) return '';
  const ext = name === 'create_svg' ? 'svg' : name === 'create_ui_prototype' ? 'sketch' : typeof args.format === 'string' ? args.format.toLowerCase() : '';
  return !ext || file.toLowerCase().endsWith(`.${ext}`) ? file : `${file.replace(/\.[^.]+$/, '')}.${ext}`;
}
export function deliverySchema<T extends {function: {name: string; description: string; parameters: Args}}>(tool: T): T {
  if (!isLocalFileWriter(tool.function.name)) return tool;
  const declaration = { type: 'array', maxItems: MAX_MANIFEST, items: { type: 'string', minLength: 1, maxLength: 160 },
    description: '本轮用户要求的所有独立成品文件名（含扩展名），不含输入文件或中间件。单文件可省略。' };
  return { ...tool, function: { ...tool.function,
    description: tool.function.description + ' 多文件交付：在同一批中按独立成品分别调用，并在首个调用的 deliveryPlan 列全交付文件名。声明清单本身不会创建文件。',
    parameters: { ...tool.function.parameters, properties: { ...tool.function.parameters.properties as Args, deliveryPlan: declaration } },
  } };
}
function readPlan(args: Args): string[] {
  return Array.isArray(args.deliveryPlan) ? args.deliveryPlan.slice(0, MAX_MANIFEST).filter(isPlainFilename) : [];
}
type ReceiptFile = { id?: string; replacesFileId?: string; name?: string; path: string; sourcePath?: string; bytes?: number; size?: number; sha256?: string };
function filesOf(call: DeliveryCall, result = parse(call.resultJson)): ReceiptFile[] {
  if (call.status !== 'completed' || isDocumentPreview(call.toolName)) return [];
  if (call.toolName === 'local_video') return getPublishedVideoFiles(call);
  if (!isSuccessfulFileResult(result) || !Array.isArray(result.files)) return [];
  if (call.toolName === 'rhino_live_document_export' && (result.readback as Args)?.verified !== true) return [];
  return result.files.filter(f => isStoredFilePath(f?.path));
}

const pathKey = (path: string) => key(path.trim().replace(/\\/g, '/').replace(/(^|\/)(?:\.\/)+/g, '$1'));

// Only the host can attest to the source of a delivered snapshot. An older
// receipt without sourcePath can identify an unambiguous input in its own call.
function scanPresent(calls: readonly DeliveryCall[], superseded?: ReadonlyMap<string, DeliveryCall>, mediaCopies?: ReadonlyMap<string, string>) {
  const pending = new Map<string, { path: string; repair: boolean }>();
  const failures = new Map<string, string[]>();
  const files = new Map<string, ReceiptFile>();
  for (const call of calls) {
    if (call.toolName !== 'present') continue;
    const result = parse(call.resultJson);
    if (result.source !== 'dsh-native' || result.nativeTool !== 'present') continue;
    const inputs = parse(call.argumentsJson).files;
    const targets = new Map<string, string>();
    if (Array.isArray(inputs)) for (const item of inputs) {
      if (isStoredFilePath(item?.path) && base(item.path)) targets.set(pathKey(item.path), item.path);
    }
    const blocked = result.notDispatched || result.dispatched === false || result.cancelled || result.outcomeUnknown
      || result.timedOut || result.aborted || result.code === 'NATIVE_EXECUTION_OUTCOME_UNKNOWN';
    const unavailable = new Set(result.partial === true && Array.isArray(result.unavailableInputs)
      ? result.unavailableInputs.filter(isStoredFilePath).map(pathKey) : []);
    const confirmed = new Set<string>();
    for (const file of blocked ? [] : filesOf(call, result)) {
      const name = key(receiptName(file));
      if (!name || (file.sourcePath !== undefined && !isStoredFilePath(file.sourcePath))) continue;
      const source = file.sourcePath && pathKey(file.sourcePath);
      if (source && base(source) !== name) continue;
      if (source && unavailable.has(source)) continue;
      const candidates = source && targets.has(source) ? [source] : [...targets.keys()].filter(input => !unavailable.has(input) && base(input) === name
        && (!source || input === source || (!/^(?:[a-z]:|\/)/.test(input) && source.endsWith('/' + input))));
      if (targets.size && candidates.length !== 1) continue;
      const input = candidates[0] || source;
      const stored = pathKey(file.path);
      const identity = source || input || stored;
      if (files.has(stored) && files.get(stored)?.sourcePath !== identity) continue;
      // A superseded snapshot still proves that its original input was delivered.
      if (!file.id || superseded?.get(file.id) !== call) files.set(stored, { ...file, sourcePath: identity });
      if (input) confirmed.add(input);
      if (source) confirmed.add(source);
      // A refused cache path may have been copied into the authorized workspace
      // under a display name. Match only an earlier, safe-to-repair attempt.
      // Explicitly requested names and counts remain separate obligations.
      const original = mediaCopies?.get(file.path);
      if (original && pending.get(pathKey(original))?.repair) confirmed.add(pathKey(original));
    }
    for (const path of confirmed) pending.delete(path);
    const failed: string[] = [];
    for (const [input, path] of targets) {
      if (confirmed.has(input)) continue;
      const repair = !blocked && ((call.status === 'error' && presentPathRejected(result.error))
        || (confirmed.size > 0 && unavailable.has(input)));
      pending.set(input, { path, repair });
      if (!blocked && (call.status === 'error' || repair)) failed.push(input);
    }
    if (failed.length) failures.set(call.id, failed);
  }
  const remaining = [...pending.values()];
  return { files, state: {
    missing: remaining.map(item => base(item.path)),
    repairInputs: remaining.filter(item => item.repair).map(item => item.path),
    repaired: (id: string) => failures.get(id)?.every(input => !pending.has(input)) ?? false,
  } };
}

export function presentDeliveryState(calls: readonly DeliveryCall[], mediaCopies?: ReadonlyMap<string, string>) {
  return scanPresent(calls, undefined, mediaCopies).state;
}

// Project just the display names of a turn's reconciled native snapshots.
// Multiple snapshots of one input identify a single file for follow-ups.
export function presentDeliveryHistory(calls: readonly DeliveryCall[]) {
  const { files, state } = scanPresent(calls, supersededNativeFiles(calls));
  const sources = new Map<string, string>();
  for (const [path, file] of files) sources.set(file.sourcePath ?? path, receiptName(file));
  return { delivered: [...sources.values()], unconfirmedAttempts: state.missing };
}

function requiresNamedReceipt(name: string) { return name === 'create_file' || name === 'create_svg'; }
export const fileHasReceipt = (call: DeliveryCall) => call.toolName === 'present'
  ? scanPresent([call]).files.size > 0 : filesOf(call).length > 0;
function writeKey(name: string, args: Args) {
  return key(deliveryTarget(name, args)) || `${name}:${base(args.artifactId) || '(unnamed)'}`;
}
export const callWriteKey = (c: DeliveryCall) => writeKey(c.toolName, parse(c.argumentsJson));
function payload(args: Args) {
  // JSON object order is immaterial at every level. Array order (slides,
  // rows, layers, etc.) is content, and a nested deliveryPlan is content too.
  const input = { ...args };
  delete input.deliveryPlan;
  return JSON.stringify(input, (_k, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const record = value as Args;
    return Object.fromEntries(Object.keys(record).sort().map(k => [k, record[k]]));
  });
}
export class FileOutputConflict extends Error {}
export function admitLocalFile(name: string, args: Args, previous: DeliveryCall[]): DeliveryCall | undefined {
  if (!isLocalFileWriter(name)) return;
  if (args.deliveryPlan !== undefined && (!Array.isArray(args.deliveryPlan) || args.deliveryPlan.length > MAX_MANIFEST || !args.deliveryPlan.every(isPlainFilename))) {
    throw new Error('交付清单只能填写独立的文件名，不能填写路径或超出数量上限。');
  }
  const candidate = writeKey(name, args);
  const keys = new Set<string>();
  const matches: DeliveryCall[] = [];
  for (const call of previous) {
    if (!isLocalFileWriter(call.toolName)) continue;
    const id = callWriteKey(call);
    keys.add(id);
    if (id === candidate) matches.push(call);
  }
  const saved = matches.find(call => {
    const files = filesOf(call);
    const target = deliveryTarget(call.toolName, parse(call.argumentsJson));
    return requiresNamedReceipt(call.toolName) && target ? files.some(file => key(receiptName(file)) === key(target)) : files.length > 0;
  });
  if (saved) {
    if (saved.toolName === name && payload(parse(saved.argumentsJson)) === payload(args)) return saved;
    throw new FileOutputConflict(`同名目标已有成功回执，未覆盖或重复写入：${deliveryTarget(name, args) || name}`);
  }
  if (!keys.has(candidate) && keys.size >= MAX_LOCAL_FILE_OUTPUTS) throw new Error(`本轮最多写入 ${MAX_LOCAL_FILE_OUTPUTS} 个不同的本地文件；此项未执行。`);
  if (matches.length >= MAX_FILE_ATTEMPTS_PER_TARGET) {
    // Slide validation rejects a request before writing. Allow corrected content
    // to fix another page, while retaining the normal bound on uncertain writes.
    const correctingSlides = name === 'create_file' && /^(?:pptx|powerpoint)$/i.test(String(args.format))
      && matches.length < 4 && matches.every(call => call.status === 'error'
        && /^(?:Error:\s*)?(?:PPT 第\s*\d+\s*页|Slide \d+\b)/i.test(String(parse(call.resultJson).error))
        && payload(parse(call.argumentsJson)) !== payload(args));
    if (!correctingSlides) throw new Error('此文件已达到尝试上限，未自动重复执行。');
  }
}

const officeWriters = new Set(['document_convert', 'document_recalculate', 'office_convert', 'office_recalculate']);
const outputTools = new Set(['create_layered_psd', 'rhino_headless_export', 'rhino_live_document_export', 'local_video', ...officeWriters]);

// Native repairs publish a new snapshot. Only a successful receipt can retire
// a specific earlier file in the same message, even when output names change.
const repairWriters = new Set(['present', 'document_convert', 'document_recalculate']);
function supersededNativeFiles(calls: readonly DeliveryCall[]) {
  const retired = new Map<string, DeliveryCall>();
  if (!calls.some(c => repairWriters.has(c.toolName) && c.resultJson?.includes('"replacesFileId"'))) return retired;
  const prior = new Map<string, DeliveryCall>();
  for (const call of calls) {
    if (call.status !== 'completed' || !repairWriters.has(call.toolName)) continue;
    const result = parse(call.resultJson);
    if (result.source !== 'dsh-native' || result.nativeTool !== call.toolName || result.cancelled || result.notDispatched
      || result.dispatched === false || result.code === 'NATIVE_EXECUTION_OUTCOME_UNKNOWN') continue;
    const files = call.toolName === 'present' ? scanPresent([call]).files.values() : filesOf(call, result);
    for (const file of files) {
      if (typeof file.id !== 'string' || !file.id || prior.has(file.id)) continue;
      const id = file.replacesFileId;
      const old = id && prior.get(id);
      if (id && old && old.id !== call.id && old.messageId === call.messageId && old.toolName === call.toolName) retired.set(id, old);
      prior.set(file.id, call);
    }
  }
  return retired;
}

// A conversion can be delivered directly or copied to the workspace and then
// published with its source. Native snapshots get new paths and call-scoped IDs.
function presentedConversions(calls: readonly DeliveryCall[], presented: Map<string, ReceiptFile>) {
  const replaced = new Set<string>();
  if (!presented.size) return replaced;
  const bySource = new Map([...presented.values()].map(f => [f.sourcePath, f]));
  for (const call of calls) {
    if (!officeWriters.has(call.toolName)) continue;
    const result = parse(call.resultJson);
    const input = isStoredFilePath(result.path) ? pathKey(result.path) : '';
    for (const file of filesOf(call, result)) {
      const stored = pathKey(file.path);
      if (presented.has(stored) || bySource.has(stored)) {
        replaced.add(stored);
        continue;
      }
      // Older receipts lack a digest. Only pair a sibling output when the
      // original input was also published and the native byte counts match.
      if (result.source !== 'dsh-native' || !input.includes('/') || !bySource.has(input)) continue;
      const sibling = input.slice(0, input.lastIndexOf('/') + 1) + key(receiptName(file));
      const copy = bySource.get(sibling);
      const bytes = file.bytes ?? file.size;
      if (sibling === input || !copy || !bytes || bytes !== (copy.bytes ?? copy.size)) continue;
      if (file.sha256 && copy.sha256 && file.sha256 !== copy.sha256) continue;
      replaced.add(stored);
    }
  }
  return replaced;
}

/** One assistant message at a time. Keep original calls intact for trace previews and file access. */
export function deliveredFiles(calls: readonly ChatToolCall[], options?: { verifyPresentInputs?: boolean }): ChatGeneratedFile[] {
  const superseded = supersededNativeFiles(calls);
  const presented = options?.verifyPresentInputs ? scanPresent(calls, superseded).files : undefined;
  const replaced = calls.some(c => officeWriters.has(c.toolName))
    ? presentedConversions(calls, presented ?? scanPresent(calls, superseded).files) : undefined;
  const outputs = new Map<string, ChatGeneratedFile>();
  for (const call of calls) {
    if (isDocumentPreview(call.toolName)) continue;
    for (const file of getGeneratedFilesFromToolCall(call)) {
      if (presented && call.toolName === 'present' && !presented.has(pathKey(file.path))) continue;
      if (superseded.get(file.id) === call) continue;
      if (officeWriters.has(call.toolName) && replaced?.has(pathKey(file.path))) continue;
      const path = /^(?:[a-z]:[\\/]|\\\\)/i.test(file.path) ? pathKey(file.path) : file.path;
      outputs.set(JSON.stringify([path, file.modelId, file.revision]), file);
    }
  }
  return [...outputs.values()];
}

export function assessFileDelivery(calls: DeliveryCall[], text = '', mediaCopies?: ReadonlyMap<string, string>) {
  const requested = explicitFileDelivery(text);
  const expected = new Map<string, string>();
  for (const name of requested.names) expected.set(key(name), name);
  const superseded = supersededNativeFiles(calls);
  const { files: paths, state } = scanPresent(calls, superseded, mediaCopies);
  const replaced = presentedConversions(calls, paths);
  let conflicts = false;
  for (const c of calls) {
    if (!isLocalFileWriter(c.toolName) && !outputTools.has(c.toolName) && c.toolName !== 'create_forma_model') continue;
    const args = parse(c.argumentsJson);
    const result = parse(c.resultJson);
    const files = filesOf(c, result);
    if (c.toolName === 'create_forma_model' && (result.operation !== 'build' || !files.length)) continue;
    if (c.toolName === 'local_video' && args.operation !== 'publish') continue;
    const target = deliveryTarget(c.toolName, args);
    for (const n of readPlan(args)) expected.set(key(n), n);
    if (c.status === 'error' && result.deliveryConflict === true) conflicts = true;
    if ((target && requiresNamedReceipt(c.toolName)) || (!files.length && !result.reusedCompletedFile)) {
      // Conversion can be an intermediate step with a host-selected output
      // name. Its tool name must never become a permanent missing filename.
      const n = target || (officeWriters.has(c.toolName) ? base(args.output)
        : c.toolName === 'local_video' ? base(args.path) : c.toolName);
      if (n) expected.set(key(n), n);
    }
    for (const f of files) {
      if (f.id && superseded.get(f.id) === c) continue;
      const path = pathKey(f.path);
      if (!paths.has(path) && !(officeWriters.has(c.toolName) && replaced.has(path))) paths.set(path, f);
    }
  }
  const done = new Set([...paths.values()].map(f => key(receiptName(f))));
  const count = new Set([...paths].map(([path, f]) => {
    const source = mediaCopies?.get(f.path) ?? f.sourcePath;
    return isStoredFilePath(source) ? pathKey(source) : path;
  })).size;
  const missing = new Map([...expected].filter(([k]) => !done.has(k)));
  for (const name of state.missing) missing.set(key(name), name);
  return {
    missing: [...missing.values()],
    shortfall: Math.max(0, requested.minimum - count), conflicts, count,
  };
}
