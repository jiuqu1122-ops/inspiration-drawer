import { parseChatToolResult, type ChatToolCall } from '../model/chatTypes';
import { chatRuntimeDeliveryCandidates, documentConversionKey, type ChatRuntimeHostVerification } from './chatRuntimeHostVerification';

type Gate = Awaited<ReturnType<ChatRuntimeHostVerification['verifyForFinish']>>;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const fileChecks = new Set(['exists', 'readable', 'format_parsed', 'requested_format', 'current_revision']);
const pathKey = (path: unknown) => typeof path === 'string' ? path.replace(/\\/g, '/').replace(/^(\.\/)+/, '').toLowerCase() : '';

// Keep local paths in the host. A new tool call, different bytes, a copied
// attachment with a fresh UUID, or an edited todo are not proof of progress.
export function fileRepairSnapshot(gate: Gate, calls: readonly ChatToolCall[], repairStart = calls.length) {
  if (!gate.blockers.length && !gate.canClaimCompleted) return;
  const files = chatRuntimeDeliveryCandidates(calls).filter(file => file.kind === 'file');
  const byId = new Map(files.map(file => [file.id, file]));
  const passed = new Set<string>(), failed = new Set<string>();
  const writable = new Set<string>(), presentable = new Set<string>();
  const failedSources = new Set<string>();
  const conversions = new Map<string, string>();
  const failedFiles = new Map<string, string>();
  const unique = new Set<string>();
  const tools = new Set(['read', 'read_image', 'view_image', 'search_tools', 'todo_write', 'finish_task', 'document_render']);
  for (const blocker of gate.blockers) {
    if (blocker.status !== 'failed' || blocker.nextAction !== 'repair' || !blocker.checks.length
      || blocker.checks.some(check => check.status !== 'failed' || !fileChecks.has(check.name))
      || !byId.has(blocker.targetId)) return;
  }
  const readOnly = gate.blockers.some(b => b.checks.some(c => c.name === 'current_revision'));
  for (const report of gate.reports) {
    if (report.kind !== 'file') continue;
    const file = byId.get(report.targetId);
    if (!file) return;
    const identity = file.conversionKey ? 'conversion:' + file.conversionKey
      : file.sourceReference ? 'present:' + file.sourceReference : 'file:' + file.reference;
    if (unique.has(identity)) return;
    unique.add(identity);
    for (const check of report.checks) {
      const key = JSON.stringify([identity, check.name]);
      if (check.status === 'passed') passed.add(key);
      else if (check.status === 'failed') failed.add(key);
      else return;
    }
    if (report.status === 'failed' && !readOnly) {
      if (file.fileId && (file.sourceReference || file.conversionKey)) failedFiles.set(identity, file.fileId);
      if (file.conversionKey) {
        conversions.set(file.conversionKey, report.targetId);
        tools.add(JSON.parse(file.conversionKey)[0]);
        continue;
      }
      const source = pathKey(file.sourceReference ?? file.reference);
      presentable.add(source);
      // Never edit the immutable chat copy or overwrite an input that only
      // appeared in a present call. Require a failed, in-turn workspace write.
      if (!file.sourceReference) failedSources.add(source);
    }
  }
  if (gate.blockers.length && !failed.size) return;
  // Multi-file repairs may publish each source in a separate round. Keep
  // its present permission until acknowledged, without restoring write access.
  const unpublished = new Map<string, string>();
  for (const [index, call] of calls.entries()) {
    if (call.status !== 'completed' || !['write', 'edit', 'present'].includes(call.toolName)) continue;
    const result = parseChatToolResult(call.resultJson), args = parseChatToolResult(call.argumentsJson);
    if (!record(result) || !record(args) || result.source !== 'dsh-native' || result.nativeTool !== call.toolName
      || result.error || result.outcomeUnknown || result.dispatched === false) continue;
    if (call.toolName === 'present') {
      if (!Array.isArray(args.files) || !Array.isArray(result.files)) continue;
      for (const file of result.files.filter(record)) {
        const source = pathKey(file.sourcePath ?? file.path);
        unpublished.delete(source);
        if (!source || !presentable.has(source)) continue;
        const matches = args.files.filter(record).map(entry => pathKey(entry.path)).filter(path =>
          path && (path === source || (!/^(?:[a-z]:|\/)/.test(path) && source.endsWith('/' + path))));
        if (matches.length === 1) presentable.add(matches[0]);
      }
    } else {
      const path = pathKey(result.path), input = pathKey(args.file_path);
      if (index >= repairStart && path && input && !readOnly) unpublished.set(path, input);
      if (!path || !input || !failedSources.has(path)) continue;
      writable.add(path);
      writable.add(input);
      presentable.add(input);
    }
  }
  for (const [path, input] of unpublished) {
    presentable.add(path);
    presentable.add(input);
  }
  if (writable.size) { tools.add('write'); tools.add('edit'); }
  if (presentable.size) tools.add('present');
  return { failed, passed, writable, presentable, conversions, failedFiles, tools, readOnly };
}

type Snapshot = NonNullable<ReturnType<typeof fileRepairSnapshot>>;

// Link only immutable copies of a previously failed, host-identified output.
// The new receipt is still independently verified before the turn can finish.
export function markRepairedFiles(scope: Snapshot, call: ChatToolCall, result: Record<string, unknown>) {
  if (call.status !== 'completed' || result.source !== 'dsh-native' || result.nativeTool !== call.toolName
    || !Array.isArray(result.files) || !scope.failedFiles.size) return result;
  const conversion = documentConversionKey(call.toolName, parseChatToolResult(call.argumentsJson));
  return { ...result, files: result.files.map(file => {
    if (!record(file)) return file;
    const key = conversion ? 'conversion:' + conversion
      : call.toolName === 'present' ? 'present:' + pathKey(file.sourcePath) : '';
    const replacesFileId = scope.failedFiles.get(key);
    return replacesFileId ? { ...file, replacesFileId } : file;
  }) };
}

// Every reset requires a strictly smaller set of independently verified
// defects. A missing target cannot count as a pass. No A -> B -> A loops.
export function repairProgress(previous: Snapshot, next: Snapshot) {
  if ([...next.failed].some(key => !previous.failed.has(key))) return 'blocked';
  const resolved = [...previous.failed].filter(key => !next.failed.has(key));
  if (resolved.some(key => !next.passed.has(key))) return 'blocked';
  return resolved.length ? 'progress' : 'unchanged';
}

export function allowsRepairBatch(scope: Snapshot, calls: readonly ChatToolCall[]) {
  const converting = new Set<string>();
  return calls.every(call => {
    if (!scope.tools.has(call.toolName)) return false;
    const args = parseChatToolResult(call.argumentsJson);
    if (!record(args)) return false;
    if (call.toolName === 'write' || call.toolName === 'edit') return scope.writable.has(pathKey(args.file_path));
    if (call.toolName === 'present') return Array.isArray(args.files) && args.files.length > 0
      && args.files.every(entry => record(entry) && scope.presentable.has(pathKey(entry.path)));
    if (call.toolName === 'document_convert' || call.toolName === 'document_recalculate') {
      const key = documentConversionKey(call.toolName, args);
      if (!key || !scope.conversions.has(key) || converting.has(key)) return false;
      converting.add(key);
    }
    return true;
  });
}
