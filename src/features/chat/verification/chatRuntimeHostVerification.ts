import { invoke } from '@tauri-apps/api/core';
import { isRecoverableRead } from '../runtime/chatToolRecovery';
import { getGeneratedFilesFromToolCall, getGeneratedMediaFromToolCall, isDocumentPreview, isGeneratedMediaTool, parseChatToolResult, type ChatToolCall, type ChatToolExecutor } from '../model/chatTypes';
import { RuntimeVerificationSession, type RuntimeVerificationTarget, type VerificationScope } from './runtimeVerification';

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && !!s) : [];
const ids = (v: unknown) => Array.isArray(v) ? v.flatMap(n => record(n) && typeof n.id === 'string' ? [n.id] : []) : [];
const workflowWrites = new Set(['create_workflow', 'derive_workflow', 'canvas_create_workflow', 'canvas_create_workflow_draft', 'canvas_update_workflow_draft']);
// Draft edits can reference an existing template. Only a save creates both a
// catalog entry and a canvas module, and neither ID alone proves that save.
function workflowDraftReceipt(name: string, args: unknown, result: unknown, canvasId?: string) {
  if (name === 'canvas_create_workflow_draft') return 'editing';
  if (name !== 'canvas_update_workflow_draft') return;
  if (!record(args) || args.action !== 'save_draft_as_workflow') return 'editing';
  return canvasId && record(result) && typeof result.workflowId === 'string' && result.workflowId.trim()
    && typeof result.nodeId === 'string' && result.nodeId.trim() ? 'saved' : 'incomplete';
}
// Host serialization can reorder object properties. Array order inside the
// workflow (including the order of inputs) is meaningful and must be retained.
const canonicalJson = (value: unknown) => JSON.stringify(value, (_, v) => record(v)
  ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
const sha = async (value: unknown) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(value)));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
};
const canvasRevision = (revisions: Map<string, string>) => sha(Object.fromEntries(revisions));
function workflowStepDefinition(step: unknown) {
  if (!record(step) || !record(step.ai)) return step;
  return { ...step, ai: { ...step.ai, status: undefined, error: undefined, generatedAt: undefined,
    outputs: undefined, workflowRuntime: undefined } };
}
function canvasNodeDefinition(node: Record<string, unknown>) {
  const workflow = node.workflow;
  return { ...node, status: undefined,
    workflow: record(workflow) && Array.isArray(workflow.nodes)
      ? { ...workflow, createdAt: undefined, nodes: workflow.nodes.map(workflowStepDefinition) } : workflow };
}
type CanvasTarget = Extract<RuntimeVerificationTarget, { kind: 'canvas' }>;
type Candidate = { id: string; reference: string; kind: RuntimeVerificationTarget['kind']; format?: string; purpose?: 'draft' | 'final'; sourceReference?: string;
  agentFile?: boolean; conversionKey?: string; fileId?: string; generatedMedia?: boolean;
  localProjectRevision?: string; canvasId?: string; nodeIds?: string[]; absentNodeIds?: string[]; workflowId?: string; edgeIds?: string[] };
type Gate = ReturnType<RuntimeVerificationSession['assessFinish']>;
export type ChatRuntimeVerificationDependencies = {
  scope: () => Promise<{ accountId: string; conversationId: string } | null>;
  artifact: (candidate: Candidate, expectedRevision: string | undefined, signal: AbortSignal) => Promise<unknown>;
  canvas: (canvasId: string, signal: AbortSignal, nodeIds: readonly string[]) => Promise<unknown>;
  workflow: (workflowId: string, signal: AbortSignal) => Promise<unknown>;
  /** Must include the existing business guard and a fresh scene revision check. */
  rhinoAcceptance?: (signal: AbortSignal) => Promise<boolean>;
};

// The agent receives the real read/write/test receipts. Only product-specific
// deliverables also need the desktop application's independent acceptance checks.
const specialized = new Set([
  '3dm', '3dmx', 'step', 'stp', 'glb', 'gltf', 'obj', 'stl', 'fbx', 'blend', 'c4d', 'dwg', 'dxf',
  'pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'ods', 'odt', 'odp',
  'png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'svg', 'avif', 'tif', 'tiff', 'psd',
  'mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus',
]);
const fileFormat = (path: string) => {
  const name = path.split(/[\\/]/).pop()!;
  return name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : 'txt';
};
export const isSpecializedFile = (path: string) => specialized.has(fileFormat(path));

export function documentConversionKey(tool: string, args: unknown) {
  if (!['document_convert', 'document_recalculate'].includes(tool) || !record(args)
    || typeof args.input !== 'string' || !args.input || typeof args.format !== 'string' || !args.format
    || (args.sheet !== undefined && typeof args.sheet !== 'string')
    || Object.keys(args).some(key => !['input', 'format', 'sheet'].includes(key))) return;
  return JSON.stringify([tool, args.input, args.format, args.sheet]);
}

/** Only host-returned product receipts supply deliverable identities. Model prose,
 * finish arguments and arbitrary plugin `verified` fields never create proofs.
 */
export function chatRuntimeDeliveryCandidates(calls: readonly ChatToolCall[], canvasId?: string): Candidate[] {
  const candidates: Candidate[] = [];
  for (const call of calls) {
    if (call.status !== 'completed' || isDocumentPreview(call.toolName)) continue;
    const raw = parseChatToolResult(call.resultJson);
    const result = record(raw) ? raw : {};
    const args = parseChatToolResult(call.argumentsJson);
    const draft = workflowDraftReceipt(call.toolName, args, result, canvasId);
    if (draft === 'editing' || draft === 'incomplete') continue;
    if (['write', 'edit'].includes(call.toolName) && result.source === 'dsh-native' && result.nativeTool === call.toolName
      && typeof result.path === 'string' && result.path.trim() && !result.error && result.outcomeUnknown !== true) {
      const reference = result.path, format = fileFormat(reference);
      candidates.push({ id: `${call.id}:native-file`, reference, kind: 'file', format, agentFile: !specialized.has(format) });
    }
    if (call.toolName === 'local_project' && record(args) && ['write', 'replace', 'insert'].includes(String(args.operation))
      && typeof result.path === 'string' && result.path.trim() && typeof result.version === 'string' && result.version
      && !result.error && result.outcomeUnknown !== true) {
      const reference = result.path.replace(/\\/g, '/').replace(/^\.\//, '');
      const format = fileFormat(reference);
      candidates.push({ id: `${call.id}:project-file`, reference, kind: 'file', format, agentFile: !specialized.has(format),
        ...(typeof result.localProjectRevision === 'string' && { localProjectRevision: result.localProjectRevision }) });
    }
    for (const file of getGeneratedFilesFromToolCall(call)) {
      const conversionKey = result.source === 'dsh-native' && result.nativeTool === call.toolName
        && Array.isArray(result.files) && result.files.length === 1 && record(args) && args.format === file.format
        ? documentConversionKey(call.toolName, args) : undefined;
      const nativePresent = call.toolName === 'present' && result.source === 'dsh-native' && result.nativeTool === 'present';
      const rawFile=Array.isArray(result.files)?result.files.find(value=>record(value)&&value.path===file.path):undefined;
      const sourceReference=nativePresent
        && record(rawFile) && typeof rawFile.sourcePath==='string' && /^[a-z]:[\\/]/i.test(rawFile.sourcePath)
        ? rawFile.sourcePath.replace(/\\/g,'/').toLowerCase() : undefined;
      // A desktop present is a file snapshot, not an export of a bound Rhino
      // scene. Both need a geometry readback, only the latter has scene state.
      const sceneExport = file.format === '3dm' && !nativePresent;
      candidates.push({ id: `${call.id}:${file.id}`, reference: file.path, fileId: file.id,
        kind: sceneExport ? 'rhino' : 'file', format: file.format, ...(sourceReference&&{sourceReference}), ...(conversionKey && { conversionKey }),
        agentFile: nativePresent
          && !specialized.has(file.format.toLowerCase()) && !specialized.has(fileFormat(file.path)),
        ...(sceneExport && { purpose: result.draft === true ? 'draft' as const : 'final' as const }) });
    }
    for (const media of getGeneratedMediaFromToolCall(call)) {
      const reference = media.path || media.url;
      if (reference) candidates.push({ id: `${call.id}:${media.id}`, reference, kind: media.type,
        generatedMedia: !!media.path && isGeneratedMediaTool(call.toolName) });
    }
    const insertion = record(result.canvasInsertion) ? result.canvasInsertion : undefined;
    if (canvasId && insertion?.canvasId === canvasId && Array.isArray(insertion.nodes)) {
      const nodeIds = insertion.nodes.flatMap(n => record(n) && typeof n.nodeId === 'string' ? [n.nodeId] : []);
      if (nodeIds.length) candidates.push({ id: `${call.id}:canvas-media`, reference: `canvas:${canvasId}`, kind: 'canvas', canvasId, nodeIds });
    }
    const canvasMutation = /^(?:canvas_(?:create|add|apply|update|connect|manage|organize)|create_canvas_generator|create_workflow|derive_workflow|add_to_canvas|run_workflow)/.test(call.toolName);
    if (canvasId && canvasMutation) {
      const action = call.toolName === 'canvas_manage' && record(args) && args.action === result.action ? result.action : undefined;
      const edge = call.toolName === 'canvas_connect_nodes' || action === 'disconnect_nodes';
      const nodeIds = [...new Set([
        ...(typeof result.nodeId === 'string' ? [result.nodeId] : []),
        ...(edge && typeof result.targetId === 'string' ? [result.targetId] : []),
        ...strings(result.createdNodeIds), ...strings(result.updatedNodeIds), ...strings(result.createdInputNodeIds), ...ids(result.nodes),
      ])];
      const sealed = call.toolName === 'canvas_create_workflow' && Number.isSafeInteger(result.sealedSelectedNodes)
        && Number(result.sealedSelectedNodes) > 0 && typeof result.nodeId === 'string' && typeof result.workflowId === 'string';
      const removed = sealed || ['remove_nodes', 'delete_nodes', 'clear_canvas', 'undo'].includes(String(action))
        ? [...new Set(strings(result.removedIds))] : [];
      if (nodeIds.length || removed.length) candidates.push({ id: `${call.id}:canvas`, reference: `canvas:${canvasId}`, kind: 'canvas', canvasId, nodeIds, absentNodeIds: removed });
    }
    // Main chat can save just the catalog entry, without opening a canvas.
    const workflowId = typeof result.workflowId === 'string' ? result.workflowId : undefined;
    if (workflowId && workflowWrites.has(call.toolName)) {
      candidates.push({ id: `${call.id}:workflow`, reference: `workflow:${workflowId}`, kind: 'workflow', workflowId, nodeIds: [], edgeIds: [] });
    }
  }
  return candidates;
}

// A confirmed workspace change does not require publishing an attachment.
// Keep the attachment ledger for explicit present attempts and mixed products.
export function isAgentWorkspaceDelivery(calls: readonly ChatToolCall[]) {
  const writes = calls.filter(call => ['write', 'edit', 'local_project'].includes(call.toolName));
  if (!writes.length || calls.some(call => ['present', 'document_convert', 'document_recalculate'].includes(call.toolName)
    || (!isDocumentPreview(call.toolName) && getGeneratedFilesFromToolCall(call).length) || getGeneratedMediaFromToolCall(call).length)) return false;
  const files = chatRuntimeDeliveryCandidates(writes);
  return files.length > 0 && files.every(file => file.agentFile);
}

/** Native subprocess metadata is authoritative only on its actual, dispatched
 * execution route. A model-written JSON string or arbitrary plugin output is data.
 */
export function trustedProductExecutionUnknown(name: string, args: Record<string, unknown>, output: unknown, dispatched: boolean) {
  if (!dispatched || !record(output) || output.dispatched === false || output.scriptExecuted === false
    || (record(output.sandbox) && (output.sandbox.denied === true || output.sandbox.runnerFailed === true))) return false;
  if (output.outcomeUnknown === true && (workflowWrites.has(name)
    || name === 'local_project' && ['write', 'replace', 'insert', 'mkdir'].includes(String(args.operation))
    || ['write', 'edit'].includes(name) && output.source === 'dsh-native' && output.nativeTool === name)) return true;
  if (name === 'run_command' && output.source === 'dsh-native' && output.nativeTool === name
    && output.kind === 'foreground' && typeof output.cwd === 'string') return output.outcomeUnknown === true || output.timedOut === true || output.aborted === true;
  if (name === 'local_project' && ['run', 'ssh'].includes(String(args.operation))
    || name === 'local_computer' && args.operation === 'run_command') {
    if (args.operation !== 'ssh' && output.executionConfirmedStopped === true && Number.isInteger(output.exitCode)
      && output.aborted !== true && output.outcomeUnknown !== true) return false;
    return output.outcomeUnknown === true || (output.timedOut === true
      && ('exitCode' in output || typeof output.stdout === 'string' || typeof output.stderr === 'string'));
  }
  return name.startsWith('rhino_native_') && output.source === 'rhino' && Number.isSafeInteger(output.documentId)
    && (output.outcomeUnknown === true || output.timedOut === true);
}

/** These errors originate on the admitted Native call path, after onExecuting.
 * Match explicit Native transport receipts/codes, never arbitrary stdout or a
 * model's error-like JSON. Confirmed preflight/unchanged failures stay retryable.
 */
export function trustedProductExceptionUnknown(name: string, args: Record<string, unknown>, error: unknown, dispatched: boolean, confirmedNoWrite = false) {
  if (!dispatched || confirmedNoWrite || record(error) && (error.dispatched === false || error.scriptExecuted === false || error.executionConfirmedStopped === true)) return false;
  const code = record(error) && typeof error.code === 'string' ? error.code : '';
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (code === 'NATIVE_EXECUTION_OUTCOME_UNKNOWN' || /^NATIVE_EXECUTION_OUTCOME_UNKNOWN:/.test(message)) return !isRecoverableRead(name, args);
  const mutating = name === 'local_project' && ['run', 'ssh', 'write', 'replace', 'insert', 'mkdir'].includes(String(args.operation))
    || name === 'local_computer' && ['run_command','create_text','create_directory','copy_file'].includes(String(args.operation))
    || name.startsWith('rhino_native_');
  if (!mutating) return false;
  if (/^(?:NATIVE_EXECUTION_OUTCOME_UNKNOWN|TOOL_OUTCOME_UNKNOWN|RHINO_OUTCOME_UNKNOWN|IPC_RESPONSE_LOST|RPC_CONNECTION_LOST)$/.test(code)) return true;
  if (error instanceof DOMException && error.name === 'TimeoutError') return true;
  return /^(?:NATIVE_EXECUTION_OUTCOME_UNKNOWN|TOOL_OUTCOME_UNKNOWN|RHINO_OUTCOME_UNKNOWN|IPC_RESPONSE_LOST|RPC_CONNECTION_LOST):/.test(message)
    || /^DeepSeek Harness (?:响应超时|已退出|返回了无效响应)$/.test(message)
    || /^Rhino 本机连接中断或正忙，请检查面板和文档$/.test(message)
    || /^Rhino 后台(?:任务异常退出|没有返回(?:有效)?结果|响应过大|执行超时|任务超时|进程响应超时)[。.]?$/.test(message)
    || message === 'Rhino 后台工具未在规定时间内完成。请检查 Rhino 授权，已保存的建模步骤可继续使用。'
    || /^(?:The pipe has been ended|The pipe is being closed|No process is on the other end of the pipe)\.? \(os error (?:109|232|233)\)$/.test(message);
}

type VerificationHost = { executeTool: ChatToolExecutor; getActiveCanvasId?: () => string | undefined };
export function nativeChatRuntimeVerification(input: { conversationId: string; canvasId?: string; runId: string;
  recentMessages: () => Parameters<ChatToolExecutor>[2]['recentMessages'];
  rhinoAcceptance?: ChatRuntimeVerificationDependencies['rhinoAcceptance'] } &
  (VerificationHost | { hostRef: { readonly current: VerificationHost } })): ChatRuntimeVerificationDependencies {
  // Keep the admitted identity pinned, but use the latest host bindings after
  // each render. The pre-save executor closes over the old workflow catalog.
  const host = () => 'hostRef' in input ? input.hostRef.current : input;
  const execute = (name: string, args: Record<string, unknown>, signal: AbortSignal,
    hostReadback: Parameters<ChatToolExecutor>[2]['hostReadback']) => host().executeTool(name, args, {
    userText: '宿主只读交付核验', executionSource: 'desktop', conversationId: input.conversationId, messageId: input.runId,
    recentMessages: input.recentMessages(), canvasId: input.canvasId, signal, hostReadback,
  });
  return {
    scope: () => invoke('desktop_runtime_verification_scope', { conversationId: input.conversationId }),
    artifact: (candidate, expectedRevision) => invoke('desktop_runtime_verify_artifact', { conversationId: input.conversationId,
      reference: candidate.reference, kind: candidate.kind, ...(candidate.format && { format: candidate.format }), ...(expectedRevision && { expectedRevision }),
      ...(candidate.localProjectRevision !== undefined && { localProjectRevision: candidate.localProjectRevision }) }),
    canvas: async (canvasId, signal, nodeIds) => {
      if (host().getActiveCanvasId?.() !== canvasId) throw new Error('Verification canvas changed');
      const snapshot = await execute('app_get_context', { scopes: ['canvas'], detail: 'full' }, signal, { nodeIds });
      if (host().getActiveCanvasId?.() !== canvasId) throw new Error('Verification canvas changed');
      if (!record(snapshot) || !record(snapshot.canvas)) throw new Error('Canvas readback unavailable');
      return { ...snapshot.canvas, canvasId };
    },
    workflow: async (workflowId, signal) => {
      const nodes: unknown[] = []; let total = 0;
      let metadata: string | undefined;
      for (let offset = 0; offset < 1_000; offset += 20) {
        signal.throwIfAborted();
        const page = await execute('list_workflows', { workflowId, offset, limit: 20 }, signal, { workflowId });
        if (!record(page) || page.workflowId !== workflowId || !Array.isArray(page.nodes) || !Number.isSafeInteger(page.totalNodes)
          || page.offset !== undefined && page.offset !== offset) throw new Error('Workflow readback unavailable');
        const pageMetadata = canonicalJson({ label: page.label, userInput: page.userInput });
        if (offset && (page.totalNodes !== total || pageMetadata !== metadata)) throw new Error('Workflow changed during readback');
        metadata = pageMetadata;
        total = Number(page.totalNodes);
        if (total < 1 || total > 1_000 || page.nodes.length !== Math.min(20, total - offset)) throw new Error('Incomplete workflow readback');
        nodes.push(...page.nodes);
        if (nodes.length === total) return { workflowId, label: page.label, userInput: page.userInput, nodes };
      }
      throw new Error('Workflow readback exceeds the verification bound');
    },
    rhinoAcceptance: input.rhinoAcceptance,
  };
}

/** Initial fresh readbacks pin actual content revisions. Final readbacks never use
 * that evidence cache; they must read the host again, under the same wallet scope.
 */
export class ChatRuntimeHostVerification {
  private session?: RuntimeVerificationSession;
  private readonly targets = new Map<string, RuntimeVerificationTarget & Pick<Candidate, 'generatedMedia'>>();
  private readonly canvasPins = new Map<string, Map<string, string>>();
  private readonly nativeSourceTargets = new Map<string,string>();
  private readonly seen = new Set<string>();
  private agentFileId?: string;
  private admitted?: VerificationScope;
  private constructor(private readonly conversationId: string, private readonly deps: ChatRuntimeVerificationDependencies) {}

  static async create(conversationId: string, runId: string, deps: ChatRuntimeVerificationDependencies, expectedAccountId?: string) {
    const adapter = new ChatRuntimeHostVerification(conversationId, deps);
    const scope = await deps.scope().catch(() => null);
    if (expectedAccountId && scope?.accountId !== expectedAccountId) throw new Error('钱包账户与上下文入场不匹配，任务未发送');
    if (scope?.conversationId === conversationId && typeof scope.accountId === 'string' && scope.accountId) {
      adapter.admitted = { ...scope, runId };
      const probe = (target: Readonly<RuntimeVerificationTarget>, signal: AbortSignal) => adapter.probe(target, signal);
      adapter.session = new RuntimeVerificationSession(adapter.admitted, { file: probe, image: probe, video: probe, rhino: probe, canvas: probe, workflow: probe });
    }
    return adapter;
  }

  private async assertScope() {
    const now = await this.deps.scope();
    if (!this.admitted || now?.accountId !== this.admitted.accountId || now?.conversationId !== this.conversationId) throw new Error('Verification account changed or unavailable');
  }

  async assertCurrentScope() { await this.assertScope(); }
  setRhinoAcceptance(probe: ChatRuntimeVerificationDependencies['rhinoAcceptance']) { this.deps.rhinoAcceptance = probe; }

  /** Pair a stored file with a single, byte-identical generated media source.
   * Only this run's independently pinned host digests are eligible. The normal
   * finish gate must still re-open and verify both targets before success. */
  presentedMediaCopies(): ReadonlyMap<string, string> {
    const sources = new Map<string, string | null>();
    const copies = new Map<string, string>();
    for (const target of this.targets.values()) {
      if (!target.generatedMedia || !/^[a-f0-9]{64}$/.test(target.revision)
        || !/^(?:[a-z]:[\\/]|\/(?!\/))/i.test(target.reference)) continue;
      sources.set(target.revision, sources.has(target.revision) ? null : target.reference);
    }
    if (sources.size) for (const target of this.targets.values()) {
      if (target.kind !== 'file') continue;
      const source = sources.get(target.revision);
      if (source && fileFormat(source) === target.format) copies.set(target.reference, source);
    }
    return copies;
  }

  private async probe(candidate: Candidate & { revision?: string }, signal: AbortSignal) {
    signal.throwIfAborted(); await this.assertScope();
    let evidence: unknown;
    if (candidate.kind === 'canvas') {
      const desired = [...(candidate.nodeIds ?? []), ...(candidate.absentNodeIds ?? [])];
      const raw = await this.deps.canvas(candidate.canvasId!, signal, desired);
      if (!record(raw) || raw.canvasId !== candidate.canvasId || !Array.isArray(raw.nodes)) throw new Error('Canvas evidence unavailable');
      const nodeIds = ids(raw.nodes);
      if (nodeIds.length !== raw.nodes.length || new Set(nodeIds).size !== nodeIds.length) throw new Error('Invalid canvas node identities');
      if (desired.some(id => !nodeIds.includes(id)) && Number(raw.nodeCount) > raw.nodes.length) throw new Error('Canvas readback is partial');
      // The execution status can change independently of the saved node.
      const wanted = new Set(candidate.nodeIds);
      const revisions = new Map(await Promise.all(raw.nodes.filter(record).filter(node => wanted.has(String(node.id)))
        .map(async node => [String(node.id), await sha(canvasNodeDefinition(node))] as const)));
      evidence = { reference: candidate.reference, observedRevision: await canvasRevision(revisions), revisions,
        canvasId: raw.canvasId, nodeIds };
    } else if (candidate.kind === 'workflow') {
      const raw = await this.deps.workflow(candidate.workflowId!, signal);
      if (!record(raw) || raw.workflowId !== candidate.workflowId || !Array.isArray(raw.nodes) || !raw.nodes.length) throw new Error('Workflow evidence unavailable');
      const nodeIds = ids(raw.nodes); const edgeIds: string[] = [];
      let valid = nodeIds.length === raw.nodes.length && new Set(nodeIds).size === nodeIds.length;
      for (const node of raw.nodes) {
        if (!record(node) || !Array.isArray(node.inputs)) { valid = false; continue; }
        for (const from of node.inputs) { if (typeof from !== 'string' || !nodeIds.includes(from)) valid = false; else edgeIds.push(`${from}->${String(node.id)}`); }
      }
      const indegree = new Map(nodeIds.map(id => [id, 0])); const outgoing = new Map<string, string[]>();
      for (const node of raw.nodes.filter(record)) for (const from of strings(node.inputs)) {
        indegree.set(String(node.id), (indegree.get(String(node.id)) ?? 0) + 1);
        outgoing.set(from, [...(outgoing.get(from) ?? []), String(node.id)]);
      }
      const queue = nodeIds.filter(id => indegree.get(id) === 0); let visited = 0;
      for (let i = 0; i < queue.length; i++) { visited++; for (const next of outgoing.get(queue[i]) ?? []) {
        const degree = indegree.get(next)! - 1; indegree.set(next, degree); if (degree === 0) queue.push(next);
      } }
      valid = valid && visited === nodeIds.length;
      const observedRevision = await sha({
        label: raw.label, userInput: raw.userInput, nodes: raw.nodes.map(workflowStepDefinition),
      });
      evidence = { reference: candidate.reference, observedRevision, workflowId: raw.workflowId, nodeIds, edgeIds, valid };
    } else {
      evidence = await this.deps.artifact(candidate, candidate.revision, signal);
      if (candidate.kind === 'rhino' && candidate.purpose === 'final' && record(evidence)) {
        const accepted = await this.deps.rhinoAcceptance?.(signal);
        evidence = { ...evidence, ...(accepted !== undefined && { businessAccepted: accepted,
          ...(accepted && typeof evidence.observedRevision === 'string' && { acceptanceRevision: evidence.observedRevision }) }) };
      }
    }
    signal.throwIfAborted(); await this.assertScope();
    return evidence;
  }

  private async capture(candidate: Candidate & { revision?: string }, signal: AbortSignal) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([this.probe(candidate, signal), new Promise<null>((resolve, reject) => {
        abort = () => reject(signal.reason ?? new Error('Verification cancelled'));
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        timer = setTimeout(() => resolve(null), 60_000);
      })]);
    } finally { if (timer) clearTimeout(timer); if (abort) signal.removeEventListener('abort', abort); }
  }

  // Only refresh nodes actually written by this receipt. Re-reading the whole
  // canvas as a new baseline here would also bless unrelated external edits.
  private async pinCanvas(candidate: Candidate, signal: AbortSignal, retry = false): Promise<CanvasTarget> {
    const previous = this.targets.get(candidate.reference);
    const present = new Set(previous?.kind === 'canvas' ? previous.nodeIds : []);
    const absent = new Set(previous?.kind === 'canvas' ? previous.absentNodeIds : []);
    const pins = this.canvasPins.get(candidate.reference) ?? new Map<string, string>();
    const changed = (candidate.nodeIds ?? []).filter(id => !retry || !pins.has(id));
    const evidence = await this.capture({ ...candidate, nodeIds: changed }, signal).catch(() => null);
    signal.throwIfAborted();
    for (const id of candidate.absentNodeIds ?? []) {
      present.delete(id);
      absent.add(id);
      pins.delete(id);
    }
    for (const id of changed) {
      absent.delete(id);
      present.add(id);
      const revision = record(evidence) && evidence.revisions instanceof Map ? evidence.revisions.get(id) : undefined;
      // A missing node may be waiting for its first host commit. Never pin the
      // hash of an empty read as its content, or replace an unrelated pin on retry.
      if (typeof revision === 'string') pins.set(id, revision);
      else pins.delete(id);
    }
    this.canvasPins.set(candidate.reference, pins);
    const revision = pins.size === present.size ? await canvasRevision(pins) : `unconfirmed:${candidate.id}`;
    return { ...candidate, kind: 'canvas', canvasId: candidate.canvasId!, nodeIds: [...present], absentNodeIds: [...absent], revision };
  }

  async record(calls: readonly ChatToolCall[], canvasId: string | undefined, signal: AbortSignal, failedConversions?: ReadonlyMap<string, string>) {
    for (const candidate of chatRuntimeDeliveryCandidates(calls, canvasId)) {
      if (this.seen.has(candidate.id)) continue;
      // A bound modeling turn cannot sidestep scene acceptance via present.
      if (candidate.kind === 'file' && candidate.format === '3dm' && candidate.fileId && this.deps.rhinoAcceptance) {
        candidate.kind = 'rhino';
        candidate.purpose = 'final';
      }
      if (candidate.agentFile) {
        this.seen.add(candidate.id);
        this.agentFileId = candidate.id;
        continue;
      }
      if(candidate.sourceReference) {
        const previousReference=this.nativeSourceTargets.get(candidate.sourceReference);
        if(previousReference && previousReference!==candidate.reference) this.targets.delete(previousReference);
        this.nativeSourceTargets.set(candidate.sourceReference,candidate.reference);
      }
      // A native conversion publishes to a fresh immutable path. Supersede
      // only the failed receipt explicitly admitted for this exact operation.
      const previousId = candidate.conversionKey && failedConversions?.get(candidate.conversionKey);
      if (previousId) {
        const previous = [...this.targets.values()].find(t => t.id === previousId && t.kind === 'file');
        if (previous) this.targets.delete(previous.reference);
      }
      // Revisions of an existing artifact do not consume additional target slots.
      if (this.targets.size >= 256 && !this.targets.has(candidate.reference)) throw new Error('Runtime verification deliverable limit exceeded');
      this.seen.add(candidate.id);
      if (candidate.kind === 'canvas') {
        this.targets.set(candidate.reference, await this.pinCanvas(candidate, signal));
        continue;
      }
      const evidence = await this.capture(candidate, signal).catch(() => null);
      signal.throwIfAborted();
      const target = { ...candidate, revision: record(evidence) && typeof evidence.observedRevision === 'string' ? evidence.observedRevision : `unconfirmed:${candidate.id}`,
        ...(candidate.kind === 'workflow' && record(evidence) && { nodeIds: strings(evidence.nodeIds), edgeIds: strings(evidence.edgeIds) }) } as RuntimeVerificationTarget;
      this.targets.set(candidate.reference, target);
    }
  }

  async verifyForFinish(calls: readonly ChatToolCall[], canvasId: string | undefined, signal: AbortSignal): Promise<Gate> {
    await this.record(calls, canvasId, signal);
    const unknown = calls.filter(call => {
      if (call.status !== 'error' && call.status !== 'completed') return false;
      const args = parseChatToolResult(call.argumentsJson); const output = parseChatToolResult(call.resultJson);
      if (call.status === 'completed' && workflowDraftReceipt(call.toolName, args, output, canvasId) === 'incomplete') return true;
      return record(args) && (trustedProductExecutionUnknown(call.toolName, args, output, true)
        || call.status === 'error' && record(output) && trustedProductExceptionUnknown(call.toolName, args, { code: output.code }, true));
    });
    if (unknown.length) return { version: 1, canClaimCompleted: false, reports: [], blockers: unknown.map(call => ({ targetId: call.id,
      revision: `native-call:${call.completedAt ?? call.createdAt}`, status: 'unverified', nextAction: 'reconcile',
      checks: [{ name: 'native_execution_outcome', status: 'unverified', code: 'NATIVE_EXECUTION_OUTCOME_UNKNOWN' }] })) };
    if (!this.targets.size) {
      if (this.agentFileId) {
        signal.throwIfAborted();
        try { await this.assertScope(); } catch {
          return { version: 1, canClaimCompleted: false, reports: [], blockers: [{ targetId: this.agentFileId,
            revision: 'scope', status: 'unverified', nextAction: 'reconcile',
            checks: [{ name: 'admitted_account', status: 'unverified', code: 'VERIFICATION_SCOPE_UNAVAILABLE' }] }] };
        }
      }
      return { version: 1, canClaimCompleted: true, reports: [], blockers: [] };
    }
    try { await this.assertScope(); } catch { return { version: 1, canClaimCompleted: false, reports: [], blockers: [...this.targets.values()].map(t => ({
      targetId: t.id, revision: t.revision, status: 'unverified', nextAction: 'reconcile', checks: [{ name: 'admitted_account', status: 'unverified', code: 'VERIFICATION_SCOPE_UNAVAILABLE' }] })) }; }
    if (!this.session) throw new Error('Verification session unavailable');
    for (const [key, target] of this.targets) if (target.revision.startsWith('unconfirmed:')) {
      if (target.kind === 'canvas') {
        this.targets.set(key, await this.pinCanvas(target, signal, true));
        continue;
      }
      const evidence = await this.capture(target, signal).catch(() => null);
      signal.throwIfAborted();
      if (record(evidence) && typeof evidence.observedRevision === 'string') this.targets.set(key, { ...target, revision: evidence.observedRevision,
        ...(target.kind === 'workflow' && { nodeIds: strings(evidence.nodeIds), edgeIds: strings(evidence.edgeIds) }) });
    }
    return this.session.verifyForFinish([...this.targets.values()], { signal, timeoutMs: 60_000 });
  }
}

export function runtimeVerificationMessage(gate: Gate) {
  const [blocker] = gate.blockers;
  if (gate.blockers.length === 1 && gate.reports.some(r => r.targetId === blocker.targetId && r.kind === 'rhino')) {
    if (blocker.checks.some(c => c.code === 'PROBE_FAILED' || c.code === 'PROBE_UNAVAILABLE'))
      return '桌面端的 3DM 独立核验未返回有效结果。请检查软件安装是否完整，再核验原文件。';
    if (blocker.checks.some(c => c.code === 'VERIFICATION_TIMEOUT'))
      return '桌面端的 3DM 独立核验超时，请稍后重新核验原文件。';
    if (blocker.checks.some(c => c.name === 'current_revision' && c.status === 'failed'))
      return '独立核验时发现 3DM 文件的内容已变化，请核对文件版本。';
  }
  return gate.blockers.some(b => b.status === 'unverified')
    ? '交付结果尚未通过宿主回读核验，请先查询原文件或对象；不要重新提交未知结果的操作。'
    : '宿主回读发现交付验证失败。请更新任务计划，修复后重新验收。';
}
