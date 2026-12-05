import { explicitFileDelivery, isPlainFilename, MAX_DELIVERY_PLAN_NAMES as MAX_MANIFEST } from '../model/chatRequestedFileDelivery';
import type { ChatToolCall } from '../model/chatTypes';

// The identity of a local delivery is its output, not the name of its writer.
// Paid tools are accounted for, but never made eligible for automatic execution here.
const localWriters = new Set(['create_file', 'create_svg', 'create_ui_prototype', 'animate_ui_prototype']);
export const isLocalFileWriter = (name: string) => localWriters.has(name);
export const MAX_LOCAL_FILE_OUTPUTS = 12;
export const MAX_FILE_ATTEMPTS_PER_TARGET = 2;
type Args = Record<string, unknown>;
export type DeliveryCall = Pick<ChatToolCall, 'id' | 'toolName' | 'argumentsJson' | 'status' | 'resultJson'>;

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
function filesOf(call: DeliveryCall): { id?: string; name?: string; path: string }[] {
  if (call.status !== 'completed') return [];
  const result = parse(call.resultJson);
  return !result.error && Array.isArray(result.files) ? result.files.filter(f => f && typeof f.path === 'string' && f.path.trim()) : [];
}
type ReceiptFile = ReturnType<typeof filesOf>[number];
function receiptName(f: ReceiptFile) {
  const display = base(f.name);
  if (display) return display;
  const basename = base(f.path);
  // Older native receipts may lack the display name. Only strip a prefix
  // demonstrably belonging to this receipt, not arbitrary leading digits.
  const prefix = typeof f.id === 'string' && [f.id, f.id.replace(/^file-/, '')].find(id => id && basename.startsWith(`${id}-`));
  return prefix ? basename.slice(prefix.length + 1) : basename;
}
function requiresNamedReceipt(name: string) { return name === 'create_file' || name === 'create_svg'; }
export const fileHasReceipt = (call: DeliveryCall) => filesOf(call).length > 0;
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

export function assessFileDelivery(calls: DeliveryCall[], text = '') {
  const requested = explicitFileDelivery(text);
  const expected = new Map<string, string>();
  for (const name of requested.names) expected.set(key(name), name);
  const done = new Set<string>();
  const paths = new Map<string, string>();
  let conflicts = false;
  for (const c of calls) {
    const modelDelivered = c.toolName === 'create_forma_model' && parse(c.resultJson).operation === 'build' && fileHasReceipt(c);
    if (!isLocalFileWriter(c.toolName) && c.toolName !== 'create_layered_psd' && c.toolName !== 'rhino_headless_export' && c.toolName !== 'rhino_live_document_export' && !modelDelivered) continue;
    const args = parse(c.argumentsJson);
    const result = parse(c.resultJson);
    const files = filesOf(c);
    const target = deliveryTarget(c.toolName, args);
    for (const n of readPlan(args)) expected.set(key(n), n);
    if (c.status === 'error' && result.deliveryConflict === true) conflicts = true;
    if ((target && requiresNamedReceipt(c.toolName)) || (!files.length && !result.reusedCompletedFile)) {
      const n = target || c.toolName;
      expected.set(key(n), n);
    }
    for (const f of files) {
      const path = key(f.path.replace(/\\/g, '/'));
      const logicalName = key(receiptName(f));
      if (paths.has(path) && paths.get(path) !== logicalName) continue;
      paths.set(path, logicalName);
      done.add(logicalName);
    }
  }
  return {
    missing: [...expected].filter(([k]) => !done.has(k)).map(([,name]) => name),
    shortfall: Math.max(0, requested.minimum - done.size), conflicts, count: paths.size,
  };
}
