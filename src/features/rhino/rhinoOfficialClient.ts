import { FullPermissionRequired } from '../chat/runtime/chatWorkspace';
import { invoke } from '@tauri-apps/api/core';
import type { ChatToolExecutionContext } from '../chat/model/chatTypes';
import type { RhinoMotionPlan } from './rhinoMotionPlan';
import { rhinoNativeFunctionName } from './rhinoClient';
import { compareDocumentGeometrySnapshots, hasExplicitRhinoGeometryMutation, RhinoDocumentGeometryWriteError, type DocumentGeometrySnapshot } from './rhinoDocumentGeometry';
import { classifyOfficialRhinoFailure, hasOfficialScriptFailure, nativePythonFailure, UNSAFE_DIAGNOSTIC_LABEL } from './rhinoErrorDiagnostic';
import { rhinoToolObservation } from './rhinoGhSafety';
import { RhinoInspectionFailure } from './rhinoInspectionFailure';
import { buildOfficialRhinoAgentInstruction } from './rhinoOfficialAgent';
import { checkpointExplanation } from './rhinoWriteFollowUp';
import { lockRhinoCanvas, registerRhinoNativeTools, type RhinoNativeTool } from './rhinoProtocol';
import { isRhinoClosedSolidRequest, isRhinoDocumentWriteRequest, selectedRhinoDocumentName } from './rhinoRequestIntent';
import { isConfirmedRhinoScriptFailure, RhinoNativeMcpToolError, rhinoExecutableScriptCode } from './rhinoScriptPreflight';
import { getRhinoNativeWorkflowPhase, isRhinoCameraTool, officialRhinoPrivateFields, validateRhinoNativeArguments } from './rhinoWorkflow';

type Data = Record<string, unknown>;
type Mode = 'draft' | 'live';
type OfficialTarget = { transport: 'official-mcp'; slotId: string; pid: number; port: number; documentId: number; processToken: string; owned: boolean; version: string };
type RawTool = { name: string; description?: string; inputSchema: Data; annotations?: Data };
type Block = { type: string; text?: string; data?: string; mimeType?: string };
type PartialWriteEvidence = {
  version: 1; toolCallId: string; documentId: number; beforeObjectCount: number; afterObjectCount: number;
  addedCount: number; changedCount: number; deletedCount: number;
  emptyGeometryVerified?: true; emptyGeometryLayerCount?: number; missingType?: string; missingMember?: string; missingName?: string;
};
type DraftRepair = {
  original: DocumentGeometrySnapshot;
  readIds: Set<string>;
  dispatched?: string;
  verifiedCount?: number;
};
type Session = { workspaceId: string; canvasId: string; mode: Mode; accountId: string; target: OfficialTarget; tools: RhinoNativeTool[]; unknown: boolean;
  inspection?: { reason?: string; before?: number; after?: number; current?: number; listed?: number };
  supportsRepair: boolean;
  supportsEmptyRetry: boolean;
  emptyRetryLayerCount?: number;
  simplifiedViewport?: boolean;
  viewRequest?: symbol;
  framingRevision?: symbol;
  framing?: { messageId: string; box: Data };
  partialWrite?: { messageId: string; evidence: PartialWriteEvidence; diagnostic?: string; repair?: DraftRepair } };
const active = new Map<string, Session>();
type Workspace = { workspaceId: string; mode: Mode; accountId?: string; pendingLaunch?: boolean };
const workspaces = new Map<string, Workspace>();
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const validAccount = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const data = (value: unknown): Data => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
const workspaceKey = (conversation: string, canvas: string) => `rhino-official-workspace-v1:${conversation}:${canvas}`;
function rememberWorkspace(key: string, workspace: Workspace) {
  workspaces.set(key, workspace);
  try { localStorage.setItem(key, JSON.stringify(workspace)); }
  catch { /* Native and this process keep the admitted target. */ }
}
function savedWorkspace(conversation: string, canvas: string): Workspace | undefined {
  const key = workspaceKey(conversation, canvas);
  if (workspaces.has(key)) return workspaces.get(key);
  try {
    const saved = data(JSON.parse(localStorage.getItem(key) || 'null'));
    if (typeof saved.workspaceId === 'string' && uuid.test(saved.workspaceId) && (saved.mode === 'draft' || saved.mode === 'live')) {
      const workspace: Workspace = { workspaceId: saved.workspaceId, mode: saved.mode,
        ...(validAccount(saved.accountId) && { accountId: saved.accountId }),
        ...(saved.pendingLaunch === true && { pendingLaunch: true }) };
      workspaces.set(key, workspace);
      return workspace;
    }
  } catch { /* A Native binding remains authoritative when browser storage is unavailable. */ }
}
export function hasOfficialRhinoWorkspace(conversation: string, canvas: string, mode?: Mode): boolean {
  const session = active.get(conversation);
  const saved = session?.canvasId === canvas ? session : savedWorkspace(conversation, canvas);
  return Boolean(saved && (!mode || saved.mode === mode));
}
// A workspace key by itself does not prove Rhino created a document. A cached
// hint only schedules a read. Native must attest the exact failed operation.
export async function inspectOfficialRhinoStartup(conversationId: string, canvasId: string, checkLegacy = false) {
  const saved = savedWorkspace(conversationId, canvasId);
  if (saved?.mode !== 'draft' || (!saved.pendingLaunch && !checkLegacy) || !validAccount(saved.accountId)) return;
  const state = await request(conversationId, { workspaceId: saved.workspaceId, accountId: saved.accountId }, { action: 'inspect' });
  if (state.accountId !== saved.accountId || state.mode !== 'draft' || state.closed !== false || state.target !== null
    || state.hasExistingRevision !== false || (data(state.pending).action !== 'spawnDraft' && !(state.direct3dmAvailable === true && state.pending === null))
    || typeof state.startupFailure !== 'string' || !state.startupFailure.startsWith('RHINO_OUTCOME_UNKNOWN:')) return;
  return { workspaceId: saved.workspaceId, reason: state.startupFailure,
    ...(state.direct3dmAvailable === true && { directAccount: saved.accountId }) };
}

/** Inspect only the original native scope. Never prepare or create a document during a status check. */
export async function reviewOfficialRhinoState(conversationId: string, canvasId: string) {
  const saved = savedWorkspace(conversationId, canvasId);
  if (!saved || !validAccount(saved.accountId)) return;
  const state = await request(conversationId, { workspaceId: saved.workspaceId, accountId: saved.accountId }, { action: 'reviewState' });
  if (state.mode !== saved.mode || typeof state.pending !== 'boolean' || typeof state.checkpointUnconfirmed !== 'boolean') return;
  const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
  return {
    live: count(state.liveObjectCount), before: count(state.beforeObjectCount), after: count(state.afterObjectCount),
    readback: count(state.readbackObjectCount), pending: state.pending, checkpoint: state.checkpointUnconfirmed,
    file: state.checkpointUnconfirmed && typeof state.fileState === 'string' ? state.fileState : undefined,
    actual: count(state.actualBytes), reported: count(state.reportedBytes),
  };
}
function playbackWorkspace(conversationId: string, canvasId: string) {
  const saved = savedWorkspace(conversationId, canvasId);
  if (!saved || !validAccount(saved.accountId))
    throw new Error('未找到原对话的 Rhino 绑定。请在原建模对话中操作。');
  if (active.has(conversationId)) throw new Error('这段 Rhino 对话已有任务在运行。');
  return { workspaceId: saved.workspaceId, accountId: saved.accountId };
}

export function officialRhinoMotionContext(conversationId: string, canvasId: string) {
  return request(conversationId, playbackWorkspace(conversationId, canvasId), { action: 'motionContext' });
}

/** Only the native host selects a viewport and supplies the display program. */
export async function playOfficialRhinoWorkspace(conversationId: string, canvasId: string, animate: boolean, record: boolean, motionPlan?: RhinoMotionPlan) {
  const saved = playbackWorkspace(conversationId, canvasId);
  const unlock = lockRhinoCanvas(`rhino-official:${conversationId}:${saved.workspaceId}`);
  try {
    return await request(conversationId, saved, { action: 'playback', animate, record, ...(motionPlan && { motionPlan }) });
  } finally { unlock(); }
}

export const hasOfficialRhinoTurn = (conversation: string) => active.has(conversation);
export function awaitingDraftAppend(conversationId?: string, messageId?: string) {
  const partial = conversationId ? active.get(conversationId)?.partialWrite : undefined;
  return !!partial?.repair && !partial.evidence.emptyGeometryVerified && partial.messageId === messageId
    && !partial.repair.dispatched && partial.repair.readIds.size > 0;
}

function validateTarget(value: unknown, mode: Mode): OfficialTarget {
  const target = data(value);
  if (target.transport !== 'official-mcp' || typeof target.slotId !== 'string' || !target.slotId || target.slotId.length > 160
    || !Number.isSafeInteger(target.pid) || Number(target.pid) <= 0
    || !Number.isSafeInteger(target.port) || Number(target.port) <= 0 || Number(target.port) > 65535
    || !Number.isSafeInteger(target.documentId) || Number(target.documentId) <= 0
    || typeof target.processToken !== 'string' || !/^\d{10,20}$/.test(target.processToken)
    || typeof target.version !== 'string' || !target.version
    || (mode === 'draft' ? target.owned !== true : target.owned !== false))
    throw new Error('官方 Rhino MCP 没有返回可验证的进程与文档绑定。');
  return target as OfficialTarget;
}
function sameTarget(left: OfficialTarget, right: Data) {
  return left.transport === right.transport && left.version === right.version && left.slotId === right.slotId
    && left.pid === right.pid && left.port === right.port && left.documentId === right.documentId
    && left.processToken === right.processToken && left.owned === right.owned;
}
export function sameOfficialRhinoTarget(left: unknown, right: unknown) {
  try {
    return sameTarget(validateTarget(left, data(left).owned === true ? 'draft' : 'live'), data(right));
  } catch { return false; }
}
export function activeRhinoScriptTarget(conversationId: string, value: unknown) {
  const session = active.get(conversationId);
  if (session && !session.unknown && sameTarget(session.target, data(value))) return session.target;
}
/** A stored tool result alone cannot vouch for its origin or process lifetime. */
export function officialPartialWrite(conversationId: string, messageId: string, toolCallId: string, saved: unknown) {
  const session = active.get(conversationId), partial = session?.partialWrite;
  if (!session || session.unknown || !partial || partial.messageId !== messageId || partial.evidence.toolCallId !== toolCallId
    || !Object.entries(partial.evidence).every(([key, value]) => data(saved)[key] === value)) return;
  const repair = partial.repair;
  return { evidence: partial.evidence, diagnostic: partial.diagnostic,
    matchesTarget: (value: unknown) => sameTarget(session.target, data(value)),
    repair: repair && {
      dispatched: repair.dispatched, verifiedCount: repair.verifiedCount,
      inspected: (id: string) => repair.readIds.has(id),
      // Share measured bounds, never the original script or arbitrary object metadata.
      parts: repair.original.objects.map(({ min, max }) => ({ min, max })), units: repair.original.units,
    } };
}
function assertSession(conversation: string, session: Session) {
  if (active.get(conversation) !== session) throw new Error('Rhino 会话目标已变化，请返回原对话。');
}
const privateTools = /^(?:_router_|(?:list|spawn|close|adopt|kill)_slot(?:s)?$)|^(?:open|close|save|import|export)_doc$/;
const hasField = (record: Data, key: string) => Object.prototype.hasOwnProperty.call(record, key);
function modelTools(value: unknown, mode: Mode): RhinoNativeTool[] {
  if (!Array.isArray(value) || value.length > 512) throw new Error('官方 Rhino MCP 工具目录无效。');
  const names = new Set<string>();
  return value.filter((raw): raw is RawTool => typeof raw?.name === 'string' && !privateTools.test(raw.name)).map(raw => {
    if (!raw.name || names.has(raw.name) || Object.keys(data(raw.inputSchema)).length === 0)
      throw new Error('官方 Rhino MCP 工具目录存在重复名称或缺失参数结构。');
    names.add(raw.name);
    const name = rhinoNativeFunctionName(raw.name);
    const schema = structuredClone(raw.inputSchema);
    const properties = data(schema.properties);
    const hidden = officialRhinoPrivateFields(raw.name);
    for (const field of hidden) delete properties[field];
    if (isRhinoCameraTool(raw.name) && hasField(properties, 'target')) {
      properties.target = {
        type: 'object', description: 'Camera look-at point in model coordinates.',
        properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } },
        required: ['x', 'y', 'z'], additionalProperties: false,
      };
    }
    if (schema.properties) schema.properties = properties;
    if (Array.isArray(schema.required)) schema.required = schema.required.filter(field => !hidden.includes(String(field)));
    const workflowPhase = getRhinoNativeWorkflowPhase(name);
    const readOnly = raw.annotations?.readOnlyHint === true && !/^run_(?:python|csharp|command)$/.test(raw.name);
    return { name, rawName: raw.name, description: raw.description || raw.name, inputSchema: schema, transport: 'official-mcp', targetMode: mode,
      readOnly, destructive: raw.annotations?.destructiveHint === true, workflowPhase };
  });
}
function request(conversationId: string, session: Pick<Session, 'workspaceId' | 'accountId'>, payload: Data) {
  return invoke<Data>('desktop_rhino_official_mcp', {
    conversationId, workspaceId: session.workspaceId, expectedAccountId: session.accountId, request: payload,
  });
}

export async function prepareOfficialRhinoTurn(conversationId: string, canvasId: string, userText: string,
  options: { mode: Mode; requestedMajor?: 8 | 9; useExistingWorkspace?: boolean; inspectOnly?: boolean; restartFrom?: string }) {
  if (active.has(conversationId)) throw new Error('这段 Rhino 对话已有任务在运行。');
  const previous = savedWorkspace(conversationId, canvasId);
  if (options.restartFrom !== undefined) {
    // Confirmation applies to one failed launch, never to a write or a later target.
    if (options.mode !== 'draft' || options.useExistingWorkspace || options.inspectOnly
      || !previous || previous.workspaceId !== options.restartFrom
      || !(await inspectOfficialRhinoStartup(conversationId, canvasId, true))
      || previous !== savedWorkspace(conversationId, canvasId) || active.has(conversationId))
      throw new Error('Rhino 启动记录已变化，已停止重试。');
  }
  const saved = options.restartFrom ? undefined : previous;
  if (saved && saved.mode !== options.mode) throw new Error('请使用新对话切换 Rhino 建模目标，原工作件会保留。');
  if (options.useExistingWorkspace && !saved) throw new Error('找不到此对话的官方 Rhino 工作件，请打开原对话。');
  const workspaceId = saved?.workspaceId || crypto.randomUUID();
  const unlock = lockRhinoCanvas(`rhino-official:${conversationId}:${workspaceId}`);
  let session: Session | undefined;
  try {
    const key = workspaceKey(conversationId, canvasId);
    const result = await invoke<Data>('desktop_rhino_official_mcp', { conversationId, workspaceId,
      ...(previous?.accountId && { expectedAccountId: previous.accountId }),
      request: { action: 'prepare', mode: options.mode, ...(options.requestedMajor && { requestedMajor: options.requestedMajor }),
        ...(selectedRhinoDocumentName(userText) && { documentName: selectedRhinoDocumentName(userText) }),
        useExistingWorkspace: !!saved || options.useExistingWorkspace === true } }).catch(async error => {
      // Native may have already persisted a target before get_context or the
      // catalog failed. Inspect only the original ID, never dispatch another prepare.
      if (!saved) {
        const state = await invoke<Data>('desktop_rhino_official_mcp', { conversationId, workspaceId,
          ...(previous?.accountId && { expectedAccountId: previous.accountId }),
          request: { action: 'inspect' } }).catch(() => undefined);
        if (state?.mode === options.mode && validAccount(state.accountId) && (state.target || state.pending || state.direct3dmAvailable === true)
          && (!previous?.accountId || state.accountId === previous.accountId))
          rememberWorkspace(key, { workspaceId, mode: options.mode, accountId: state.accountId,
            ...(!state.target && (data(state.pending).action === 'spawnDraft' || state.direct3dmAvailable === true) && { pendingLaunch: true }) });
      }
      if (options.mode === 'live' && (error === '操作当前 Rhino 文档需要完全权限'
        || error instanceof Error && error.message === '操作当前 Rhino 文档需要完全权限')) {
        throw new FullPermissionRequired('操作当前 Rhino 文档需要完全权限。');
      }
      throw error;
    });
    if (!validAccount(result.accountId) || (previous?.accountId && result.accountId !== previous.accountId) || result.mode !== options.mode)
      throw new Error('官方 Rhino MCP 返回的账户或目标类型不匹配。');
    const target = validateTarget(result.target, options.mode);
    if (options.requestedMajor && Number(target.version.split('.')[0]) !== options.requestedMajor)
      throw new Error(`请求指定了 Rhino ${options.requestedMajor}，当前官方 MCP 版本不匹配。`);
    // Preserve admission even if the current UI permission cannot run scripts;
    // the next turn must reuse this workpiece instead of opening another Rhino.
    rememberWorkspace(key, { workspaceId, mode: options.mode, accountId: result.accountId });
    if (result.requiresFullPermission === true && (isRhinoDocumentWriteRequest(userText) || options.mode === 'draft' && !options.useExistingWorkspace))
      throw new FullPermissionRequired('在 Rhino 中运行建模脚本需要完全权限，当前还没有执行建模。');
    const tools = modelTools(result.tools, options.mode).filter(tool => !options.inspectOnly
      || (tool.readOnly && !tool.destructive && !!tool.rawName && (diagnosisTools.has(tool.rawName) || tool.rawName === 'get_viewport_image')));
    if (!tools.length) throw new Error('目标 Rhino 没有开放可用的官方 MCP 工具。');
    const identity = data(data(result.context).identity);
    // On resume a zero count alone is not enough. Native proves the same
    // layer-only checkpoint on the original target under its document lease.
    const layers = result.emptyRetryLayerCount;
    const resumedEmpty = !!saved && result.hasExistingRevision === true
      && identity.pid === target.pid && identity.processToken === target.processToken
      && identity.documentModified === true && identity.documentPath === ''
      && typeof layers === 'number' && Number.isSafeInteger(layers) && layers > 0;
    session = { workspaceId, canvasId, mode: options.mode, accountId: result.accountId, target, tools, unknown: false,
      supportsRepair: result.partialRepairVersion === 1 && options.mode === 'draft' && target.owned,
      supportsEmptyRetry: result.emptyRetryVersion === 1 && options.mode === 'draft' && target.owned
        && identity.documentId === target.documentId && identity.objectCount === 0
        && (resumedEmpty || !options.useExistingWorkspace && !result.hasExistingRevision),
      ...(resumedEmpty && { emptyRetryLayerCount: layers }) };
    active.set(conversationId, session);
    registerRhinoNativeTools(conversationId, tools);
    const current = session;
    // A pinned live document can have geometry without a prior file export.
    // Recheck the current document on every admission, including after a clear.
    const hasExistingRevision = options.mode === 'live'
      ? !!saved && identity.documentId === target.documentId && Number.isSafeInteger(identity.objectCount) && Number(identity.objectCount) > 0
      : result.hasExistingRevision === true && identity.objectCount !== 0;
    return {
      context: JSON.stringify(result.context),
      officialDocumentId: target.documentId,
      documentName: options.mode === 'draft' ? `官方 Rhino ${target.version} 独立草稿`
        : String(identity.documentName || data(result.context).documentName || '已指定的 Rhino 文档'),
      modelingInstruction: buildOfficialRhinoAgentInstruction(options.mode),
      verifiedEmptyBinding: !!saved && options.mode === 'draft' && result.verifiedLiveDraft === true
        && identity.documentId === target.documentId && identity.objectCount === 0,
      hasExistingRevision,
      exportModel: async (_mode?: 'draft'): Promise<Data> => {
        assertSession(conversationId, current);
        if (current.unknown) throw new Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: 原操作尚未确认，请保留文档并只读检查。');
        const receipt = await request(conversationId, current, { action: 'exportModel', callId: `export-${crypto.randomUUID()}` });
        assertSession(conversationId, current);
        if (!sameTarget(current.target, validateTarget(receipt.target, current.mode)) || data(receipt.readback).verified !== true
          || !Array.isArray(receipt.files) || !receipt.files.length)
          throw new Error('Rhino 交付文件缺少匹配的文档或重新读取验证。');
        return receipt;
      },
      release: () => {
        if (active.get(conversationId) === current) { active.delete(conversationId); registerRhinoNativeTools(conversationId, []); }
        // The official router owns draft Rhino processes. A turn ending is NOT
        // a request to close that router or abandon the conversation's workpiece.
        unlock();
      },
    };
  } catch (error) {
    if (session && active.get(conversationId) === session) { active.delete(conversationId); registerRhinoNativeTools(conversationId, []); }
    unlock(); throw error;
  }
}
export function getOfficialRhinoTools(conversationId: string) {
  return (active.get(conversationId)?.tools || []).map(tool => ({ type: 'function' as const,
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } }));
}
function snapshot(value: unknown, target: OfficialTarget): DocumentGeometrySnapshot | undefined {
  const record = data(value);
  if (record.version !== 1 || record.documentId !== target.documentId || record.documentChanged !== false || record.readOnly !== true
    || !Array.isArray(record.objects) || record.objects.length !== record.objectCount || record.objects.length > 5000
    || record.objects.some(item => typeof item?.id !== 'string' || typeof item?.fingerprint !== 'string')
    || new Set(record.objects.map(item => item.id)).size !== record.objects.length) return;
  return record as DocumentGeometrySnapshot;
}

// Match the host's explicit no-save result. A zero object count alone
// cannot establish that the layer metadata and dirty flag stayed unchanged.
export function isUnmodifiedEmptyCheckpoint(value: unknown) {
  const cp = data(value);
  return cp.outcome === 'not_required' && cp.reason === 'unchanged_empty_draft'
    && cp.beforeModified === false && cp.afterModified === false
    && !cp.error && !cp.checkpointFailed && !cp.outcomeUnknown && !cp.cancelled && !cp.reusedCompletedReceipt
    && !cp.resultOmitted && !cp.writeBlocked && !cp.inspectionFailed && !cp.files && !cp.readback;
}

function verifiedEmptyDraft(session: Session, reply: Data, before?: DocumentGeometrySnapshot, after?: DocumentGeometrySnapshot,
  geometryOnly = false) {
  const content = data(reply.result).content;
  const skipped = !geometryOnly && isUnmodifiedEmptyCheckpoint(reply.checkpoint)
    && !reply.readback && !reply.files && !reply.emptyGeometryVerified && !reply.emptyDraftUnchanged
    && !reply.partialWriteEvidence && !reply.officialTargetMismatch
    && !data(reply.beforeSnapshot).truncated && !data(reply.afterSnapshot).truncated
    && reply.outcome === 'completed' && !reply.outcomeUnknown && Array.isArray(content) && content.length > 0;
  if (session.mode !== 'draft' || !session.target.owned || session.unknown || reply.mode !== 'draft'
    || reply.toolOutcome !== 'completed' || (!skipped && (geometryOnly ? reply.emptyGeometryVerified : reply.emptyDraftUnchanged) !== true)
    || reply.error || reply.resultOmitted || reply.reusedCompletedReceipt || reply.cancelled || reply.checkpointFailed || reply.outcomeUnknown
    || reply.inspectionFailed || reply.writeBlocked || !before || !after || before.objectCount !== 0 || after.objectCount !== 0
    || !before.units || before.units !== after.units || !(before.tolerance > 0) || before.tolerance !== after.tolerance) return false;
  if (skipped) return typeof reply.operationId === 'string' && !!reply.operationId;
  const cp = data(reply.checkpoint), source = data(cp.sourceState);
  const emptyReadback = (read: Data) => read.verified === true && read.units === before.units
    && read.objectCount === 0 && Array.isArray(read.objects) && read.objects.length === 0;
  return typeof reply.operationId === 'string' && !!reply.operationId && cp.operationId === reply.operationId + ':checkpoint'
    && cp.outcome === 'completed' && cp.mode === 'draft' && !cp.checkpointFailed && !cp.error && !cp.resultOmitted
    && !cp.outcomeUnknown && !cp.cancelled && !cp.reusedCompletedReceipt && !cp.inspectionFailed && !cp.writeBlocked
    && sameTarget(session.target, data(cp.target)) && source.pid === session.target.pid
    && source.processToken === session.target.processToken && source.documentId === session.target.documentId
    && source.pathPreserved === true && source.pathBefore === '' && source.pathAfter === ''
    && source.modifiedPreserved === true && typeof source.modifiedBefore === 'boolean' && source.modifiedBefore === source.modifiedAfter
    && (!source.modifiedBefore || geometryOnly && !reply.emptyDraftUnchanged)
    && !cp.reusedCompletedReceipt && !cp.cancelled && !cp.inspectionFailed && !cp.writeBlocked
    && emptyReadback(data(cp.readback)) && emptyReadback(data(reply.readback));
}

// This is deliberately narrower than diagnostic display. Match an isolated
// router failure to executable code, never to stdout, comments or a quoted example.
function missingOfficialLookup(result: Data, blocks: Block[], script: unknown) {
  const block = blocks[0];
  if (typeof script !== 'string' || blocks.length !== 1 || block.type !== 'text' || typeof block.text !== 'string'
    || block.text.length > 1024 || Object.keys(block).length !== 2 || block.text.match(/"\s*:/g)?.length !== 3
    || Object.keys(result).some(key => key !== 'content' && key !== 'isError')) return;
  try {
    const envelope = data(JSON.parse(block.text)), payload = data(envelope.payload);
    if (Object.keys(envelope).length !== 1 || Object.keys(payload).length !== 2 || payload.error !== 'Failed'
      || typeof payload.message !== 'string') return;
    const code = rhinoExecutableScriptCode('rhino_native_run_python', script);
    const name = /^name '([A-Za-z_]\w{0,63})' is not defined$/.exec(payload.message)?.[1];
    if (name && !UNSAFE_DIAGNOSTIC_LABEL.test(name) && unboundPythonUse(code, name)) return { missingName: name };
    const match = /^type object '([A-Za-z_]\w{0,63})' has no attribute '([A-Za-z_]\w{0,63})'$/.exec(payload.message);
    if (match && new RegExp('\\b' + match[1] + '\\s*\\.\\s*' + match[2] + '\\b')
      .test(code)) return { missingType: match[1], missingMember: match[2] };
  } catch { /* No trusted diagnostic. */ }
}

// Match a bare name even in Array[Brep] or isinstance(x, Brep). A qualified
// rg.Brep or a preceding, explicit top-level import resolves that lookup.
function unboundPythonUse(code: string, name: string) {
  const bare = new RegExp('(?:^|[^\\w.])' + name + '\\b');
  for (const line of code.replace(/\\\r?\n/g, ' ').replace(/\.\s+/g, '.').split(/\r?\n/)) {
    if (!bare.test(line)) continue;
    const imported = /^(?:from\s+[\w.]+\s+)?import\s+([^;]+)$/.exec(line);
    if (!imported) return true;
    for (const part of imported[1].split(',')) {
      const binding = /^([\w.]+)(?:\s+as\s+(\w+))?$/.exec(part.trim());
      if (binding && (binding[2] ?? binding[1].split('.')[0]) === name) return false;
    }
  }
  return false;
}

export function emptyDraftCorrectionIssue(script: unknown, member?: string, missingName?: string) {
  if (typeof script !== 'string' || (!member && !missingName)) return '需要提供修正后的建模脚本。';
  const code = rhinoExecutableScriptCode('rhino_native_run_python', script);
  if (member && new RegExp('\\.\\s*' + member + '\\b').test(code)) return '脚本仍调用了不可用的方法，请改用已确认可用的建模接口。';
  if (missingName && (!/^[A-Za-z_]\w{0,63}$/.test(missingName) || unboundPythonUse(code, missingName)))
    return '脚本仍含未定义的名称。请先显式导入该名称，或使用已导入模块的限定名。';
  if (/\.\s*(?:Layers\s*\.\s*(?!Find\w*\b|Count\b|Get\w*\b)\w+|(?:Add|Delete|Rename|Purge|Modify)Layer\w*|Delete\w*|Purge\w*|Clear|Replace|RunScript|Undo|Save\w*)\s*\(/.test(code)
    || !/\.\s*Objects\s*\.\s*Add\w*\s*\(/.test(code)) return '只允许复用已有图层并用文档 Objects.Add 系列方法补建几何，不要改动图层或清空文档。';
}

function verifiedDraftCheckpoint(session: Session, reply: Data) {
  const cp = data(reply.checkpoint), source = data(cp.sourceState);
  return session.supportsRepair && reply.mode === 'draft' && reply.toolOutcome === 'completed' && !reply.reusedCompletedReceipt
    && !reply.outcomeUnknown && !cp.outcomeUnknown && !reply.cancelled && !reply.checkpointFailed
    && !cp.cancelled && !cp.reusedCompletedReceipt && !cp.inspectionFailed && !cp.writeBlocked
    && !reply.error && !reply.resultOmitted && !reply.inspectionFailed && !reply.writeBlocked && !session.unknown
    && typeof reply.operationId === 'string' && !!reply.operationId && cp.operationId === reply.operationId + ':checkpoint'
    && cp.mode === 'draft' && cp.outcome === 'completed' && !cp.error && !cp.checkpointFailed && !cp.resultOmitted
    && sameTarget(session.target, data(cp.target)) && source.pid === session.target.pid && source.processToken === session.target.processToken
    && source.documentId === session.target.documentId && source.pathPreserved === true && source.pathBefore === '' && source.pathAfter === ''
    && source.modifiedPreserved === true && typeof source.modifiedBefore === 'boolean' && source.modifiedBefore === source.modifiedAfter;
}

const finitePoint = (v: unknown): v is number[] => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);

// The native snapshot parser has already checked the document serial, count
// and unique IDs. Compare every object, including attributes outside the fingerprint.
function matchingInventory(before: DocumentGeometrySnapshot, after: DocumentGeometrySnapshot) {
  if (before.objectCount !== after.objectCount || typeof before.units !== 'string' || !before.units.trim()
    || before.units !== after.units || !Number.isFinite(before.tolerance) || before.tolerance <= 0
    || before.tolerance !== after.tolerance) return;
  const originals = new Map(before.objects.map(p => [p.id, p]));
  for (const item of after.objects) {
    const { id, geometryType, fingerprint, min, max } = item;
    if (typeof id !== 'string' || !uuid.test(id) || id === '00000000-0000-0000-0000-000000000000'
      || typeof geometryType !== 'string' || !/^Rhino\.Geometry\.\w+$/.test(geometryType)
      || typeof fingerprint !== 'string' || !fingerprint.trim() || item.valid !== true || item.isValid === false
      || item.bboxValid !== true || !finitePoint(min) || !finitePoint(max) || min.some((v, i) => v > max[i])
      || JSON.stringify(originals.get(id)) !== JSON.stringify(item)) return;
  }
  return originals;
}

// Live sessions have no owned draft or draft repair lease. Independent host
// probes can establish unchanged geometry, never absence of other side effects.
function verifiedUnchangedLive(session: Session, reply: Data, before: DocumentGeometrySnapshot, after: DocumentGeometrySnapshot) {
  const clean = (r: Data) => r.mode === 'live' && r.outcome === 'completed' && sameTarget(session.target, data(r.target))
    && !r.error && !r.cancelled && !r.outcomeUnknown && !r.resultOmitted && !r.reusedCompletedReceipt
    && !r.inspectionFailed && !r.writeBlocked && !r.checkpointFailed && !r.officialTargetMismatch;
  if (session.mode !== 'live' || session.target.owned || session.unknown || !clean(reply)
    || reply.toolOutcome !== 'completed' || typeof reply.operationId !== 'string' || !reply.operationId.trim()
    || reply.emptyDraftUnchanged || reply.emptyGeometryVerified || reply.partialWriteEvidence
    || [before, after].some(s => data(s).truncated || data(s).resultOmitted || data(s).error)) return false;
  const originals = matchingInventory(before, after);
  if (!originals) return false;
  const cp = data(reply.checkpoint);
  if (reply.checkpoint !== undefined && (!clean(cp) || cp.operationId !== reply.operationId + ':checkpoint')) return false;
  const source = data(cp.sourceState);
  if (cp.sourceState !== undefined && (source.pid !== session.target.pid || source.processToken !== session.target.processToken
    || source.documentId !== session.target.documentId || source.pathPreserved !== true || source.modifiedPreserved !== true
    || source.pathBefore !== source.pathAfter || source.modifiedBefore !== source.modifiedAfter)) return false;
  return [cp.readback, reply.readback].every(value => {
    if (value === undefined) return true;
    const read = data(value);
    return read.verified === true && read.units === after.units && read.objectCount === after.objectCount
      && Array.isArray(read.objects) && read.objects.length === originals.size
      && new Set(read.objects.map(item => item?.id)).size === originals.size
      && read.objects.every(item => item?.valid === true && originals.has(item.id));
  });
}

// Unchanged geometry can include reference curves, open surfaces, meshes or SubD.
// The checkpoint program verifies geometry equality but measures volume only for
// closed Breps. This proof is exclusively for inspection after a script error.
type DraftBoundsCheck = { units: 'Millimeters'; absoluteTolerance: number; maxBoundsDelta: number; comparisonTolerance: number };
function verifiedUnchangedDraft(session: Session, reply: Data, before: DocumentGeometrySnapshot, after: DocumentGeometrySnapshot,
  report?: (check: DraftBoundsCheck) => void) {
  if (!verifiedDraftCheckpoint(session, reply) || !after.objectCount) return false;
  const originals = matchingInventory(before, after);
  if (!originals) return false;
  const validRead = (read: Data) => read.verified === true && read.units === after.units && read.objectCount === after.objectCount
    && Array.isArray(read.objects) && read.objects.length === originals.size
    && new Set(read.objects.map(p => p?.id)).size === originals.size && read.objects.every(p => {
      const original = originals.get(p?.id);
      if (!original || p.valid !== true || original.name !== p.name
        || (p.type === undefined ? original.geometryType !== p.geometryType : original.geometryType !== 'Rhino.Geometry.' + p.type)) return false;
      // The live snapshots must match exactly. A serialized curved Brep may
      // recompute slightly different extrema even after native GeometryEquals.
      // Use at most one micron only for a verified, volume-matched 3DM solid.
      const tolerance = read.publishedVerified === true && after.units === 'Millimeters'
        && Number.isFinite(after.tolerance) && p.type === 'Brep' && p.closed === true
        && typeof original.volume === 'number' && Number.isFinite(original.volume)
        && Number.isFinite(p.volume) && Math.abs(p.volume - original.volume) <= 1e-6
        ? Math.max(1e-6, Math.min(0.001, after.tolerance)) : 1e-6;
      if (!finitePoint(original.min) || !finitePoint(original.max) || !finitePoint(p.min) || !finitePoint(p.max)
        || p.min.some((v: number, i: number) => v > p.max[i])) return false;
      const delta = Math.max(...original.min.map((v, i) => Math.abs(v - p.min[i])),
        ...original.max.map((v, i) => Math.abs(v - p.max[i])));
      if (delta > 1e-6 && after.units === 'Millimeters' && Number.isFinite(after.tolerance) && Number.isFinite(delta)) {
        report?.({ units: 'Millimeters', absoluteTolerance: after.tolerance, maxBoundsDelta: delta, comparisonTolerance: tolerance });
      }
      if (delta > tolerance) return false;
      if (original.geometryType !== 'Rhino.Geometry.Brep') return true;
      return original.isValid === true && typeof original.isSolid === 'boolean' && p.closed === original.isSolid
        && (!p.closed || original.solidOrientation === 'Outward' && Number.isFinite(p.volume) && p.volume > 0);
    });
  return validRead(data(data(reply.checkpoint).readback)) && validRead(data(reply.readback));
}

function verifiedDraftParts(session: Session, reply: Data, after: DocumentGeometrySnapshot) {
  const cp = data(reply.checkpoint);
  const ids = new Set(after.objects.map(p => p.id));
  const validRead = (read: Data) => read.verified === true && read.units === after.units && read.objectCount === after.objectCount
    && Array.isArray(read.objects) && read.objects.length === ids.size
    && new Set(read.objects.map(p => p?.id)).size === ids.size && read.objects.every(p =>
      p?.valid === true && p.closed === true && Number.isFinite(p.volume) && p.volume > 0 && ids.has(p.id));
  const point = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  return verifiedDraftCheckpoint(session, reply)
    && after.objects.every(p => uuid.test(String(p.id)) && p.geometryType === 'Rhino.Geometry.Brep' && !!p.fingerprint && p.valid === true && p.bboxValid === true
      && p.isValid === true && p.isSolid === true && p.solidOrientation === 'Outward' && point(p.min) && point(p.max))
    && validRead(data(cp.readback)) && validRead(data(reply.readback));
}

// The complete post-write snapshot includes unchanged parts. A delta alone
// would crop the assembly down to the most recently edited component.
function assemblyBox(after: DocumentGeometrySnapshot): Data | undefined {
  if (!after.objectCount || !after.units) return;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const { visible, hidden, min, max } of after.objects) {
    if (visible !== true || hidden !== false || !Array.isArray(min) || !Array.isArray(max)) return;
    for (let i = 0; i < 3; i++) {
      if (!(min[i] < max[i])) return;
      lo[i] = Math.min(lo[i], min[i]);
      hi[i] = Math.max(hi[i], max[i]);
    }
  }
  if (!hi.every((n,i) => Number.isFinite(n - lo[i]))) return;
  const xyz = ([x,y,z]: number[]) => ({ x,y,z });
  return { boxMin: xyz(lo), boxMax: xyz(hi) };
}

function supportsAssemblyBox(tool: RhinoNativeTool, args: Data, userText: string) {
  if (Object.keys(args).some(k => !['view','displayMode','width','height'].includes(k))
    || (hasField(args, 'view') && !/^(?:perspective|front|back|top|bottom|left|right)$/i.test(String(args.view)))
    || /局部|选中|所选|特写|放大|缩放|当前视|原视|相机|镜头|取景|裁剪|框选|细节图|\b(?:selected|selection|detail|close[- ]?up|zoom|camera|crop|current view)\b/iu.test(userText)) return false;
  const props = data(tool.inputSchema?.properties);
  const corners = [data(props.boxMin), data(props.boxMax)];
  if (!corners.every(p => p.type === 'object' && ['x','y','z'].every(axis => data(data(p.properties)[axis]).type === 'number')
    && (!p.required || (Array.isArray(p.required) && p.required.every(key => ['x','y','z'].includes(key)))))) return false;
  // Some catalogs need a separate zoom mode. Never infer it from field names.
  const docs = [tool.description, ...corners.map(p => p.description), data(props.zoom).description].join(' ');
  return /(?:fit|frame|zoom)\w* (?:to |the |a |model |viewport |view |specified |given |custom )*(?:bounding box|boxMin\s+and\s+boxMax)/i.test(docs)
    && !/\b(?:requires?|must|only|unless|ignored|if zoom|when zoom)\b|zoom\s*[:=]/i.test(docs);
}

// Some official catalogs mark this tool as writable because applying a
// display mode changes the viewport. Only the host-owned draft may opt in.
function draftDisplayModes(tool: RhinoNativeTool, session: Session, args: Data) {
  if (session.mode !== 'draft' || !session.target.owned || session.unknown || tool.destructive
    || tool.rawName !== 'get_viewport_image' || tool.transport !== 'official-mcp'
    || (hasField(args, 'displayMode') && String(args.displayMode).toLowerCase() !== 'shaded')) return;
  const schema = data(data(tool.inputSchema?.properties).displayMode);
  if (schema.const || schema.pattern || schema.oneOf || schema.anyOf || schema.$ref
    || (schema.type !== 'string' && !(Array.isArray(schema.type) && schema.type.includes('string')))) return;
  const modes = schema.enum;
  if (modes === undefined) return { shaded: 'Shaded', rendered: 'Rendered' };
  if (!Array.isArray(modes)) return;
  const option = (name: string) => modes.find(mode => typeof mode === 'string' && mode.toLowerCase() === name);
  const shaded = option('shaded'), rendered = option('rendered');
  if (shaded && rendered) return { shaded, rendered };
}

function cleanViewport(reply: Data, target: OfficialTarget) {
  const result = data(reply.result), structured = data(result.structuredContent);
  return reply.outcome === 'completed' && sameTarget(target, data(reply.target))
    && !reply.cancelled && !reply.inspectionFailed && !reply.writeBlocked && !reply.outcomeUnknown
    && !reply.reusedCompletedReceipt && !reply.resultOmitted && !reply.error
    && !result.isError && !result.error && !structured.isError && !structured.error && Array.isArray(result.content);
}

async function optionalRenderedImage(send: (id: string, args: Data) => Promise<Data>, args: Data,
  session: Session, current: () => boolean, signal?: AbortSignal) {
  const frame = async () => {
    if (!current()) return;
    const reply = await send('viewport-' + crypto.randomUUID(), args);
    if (!current() || !cleanViewport(reply, session.target)) return;
    const blocks = viewportBlocks(data(reply.result).content as Block[]);
    const images = blocks.filter(block => block.type === 'image');
    if (images.length === 1) return images[0];
  };
  try {
    // Changing display mode is asynchronous. The first capture can still be
    // the previous back buffer; accept only a fresh frame after redraw.
    if (!await frame() || !current()) return;
    await new Promise<void>(resolve => {
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      }
      const timer = setTimeout(done, 350);
      signal?.addEventListener('abort', done, { once: true });
    });
    return await frame();
  } catch {
    // This optional observation cannot invalidate the first frame or block
    // the independent, host-verified model export.
    return;
  }
}

// Only a confirmed argument failure can trigger a second local capture.
// A failed connection, missing identity, or uncertain result is never replayed.
function viewportParameterError(reply: Data, target: OfficialTarget) {
  if (reply.outcome !== 'completed' || reply.writeBlocked || reply.inspectionFailed || reply.reusedCompletedReceipt
    || reply.resultOmitted || reply.error || !sameTarget(target, data(reply.target))) return false;
  const result = data(reply.result);
  if (!Array.isArray(result.content)) return false;
  const error = (item: Data) => {
    if (item.isError !== true && data(item.structuredContent).isError !== true) return false;
    if (data(item.error).code === -32602) return true;
    return Array.isArray(item.content) && item.content.some(block => block?.type === 'text'
      && /invalid (?:params|parameter|argument)|(?:cameraLocation|target|boxMin|boxMax|zoom).{0,40}(?:expected|invalid|must be)|参数(?:无效|错误)/i.test(String(block.text).slice(0, 500)));
  };
  return error(result) || result.content.some(block => {
    if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length > 8192) return false;
    try { return error(data(JSON.parse(block.text))); } catch { return false; }
  });
}

// Match Native diagnostic_read exactly. A read-only catalog hint alone does
// not authorize a viewport capture or a graph operation during an unknown write.
const diagnosisTools = new Set(['get_context', 'list_objects', 'get_selection']);
function inspectionOnly(session: Session) {
  const facts = session.inspection;
  return [
    facts?.reason || '原操作尚未确认。',
    facts?.before !== undefined && facts.after !== undefined && `写入前 ${facts.before} 个对象，写入后 ${facts.after} 个对象。`,
    facts?.current !== undefined && `检查时文档有 ${facts.current} 个对象。`,
    facts?.listed !== undefined && `对象列表本页返回 ${facts.listed} 项。`,
    '只允许检查 get_context、list_objects、get_selection。请根据已有结果说明情况，不再请求视口截图或重跑建模。',
  ].filter(Boolean).join('');
}

function rememberInspection(session: Session, raw: string, content: string) {
  if (raw !== 'get_context' && raw !== 'list_objects') return;
  let envelope: Data;
  try { envelope = data(JSON.parse(content)); } catch { return; }
  const payload = data(envelope.payload), document = data(payload.document);
  if ([envelope, payload, document].some(value => value.error || value.isError
    || value.documentId !== undefined && value.documentId !== session.target.documentId)) return;
  const facts = session.inspection ??= {};
  if (raw === 'get_context' && typeof document.objectCount === 'number' && Number.isSafeInteger(document.objectCount)
    && document.objectCount >= 0) facts.current = document.objectCount;
  if (raw === 'list_objects' && Array.isArray(payload.objects) && payload.count === payload.objects.length)
    facts.listed = payload.objects.length;
}

export async function executeOfficialRhinoTool(conversationId: string, canvasId: string, name: string, args: Data, context: ChatToolExecutionContext): Promise<Data> {
  const session = active.get(conversationId);
  if (!session || session.canvasId !== canvasId) throw new Error('官方 Rhino 工具没有匹配的会话和画布。');
  const tool = session.tools.find(tool => tool.name === name);
  if (!tool?.rawName) throw new Error('该工具不在当前文档的官方 MCP 目录中。');
  if (session.unknown && (!tool.readOnly || tool.destructive || !diagnosisTools.has(tool.rawName))) {
    // A locally rejected preview must not look like another uncertain write.
    const prefix = tool.readOnly ? '' : 'RHINO_NATIVE_OUTCOME_UNCONFIRMED: ';
    throw Object.assign(new Error(prefix + '本次请求未发送。' + inspectionOnly(session)), { dispatched: false });
  }
  const modes = draftDisplayModes(tool, session, args);
  if (modes) args = { ...args, displayMode: modes.shaded };
  const validation = validateRhinoNativeArguments(tool, args);
  if (!validation.valid) throw new Error(validation.message);
  if (!context.toolCallId) throw new Error('官方 Rhino 工具缺少本轮执行标识，操作未发送。');
  context.signal?.throwIfAborted();
  const partial = session.partialWrite;
  const repair = partial?.messageId === context.messageId ? partial.repair : undefined;
  const empty = partial?.evidence.emptyGeometryVerified;
  // The binding travels outside model arguments. Native resolves the failed
  // operation from its own store and checks the snapshot again before editing.
  let repairOf: string | undefined, emptyRetryOf: string | undefined;
  if (empty && !tool.readOnly && !repair) throw new Error('原草稿与本次补做请求不匹配。');
  if (repair && !tool.readOnly && !repair.verifiedCount) {
    if (repair.dispatched || !repair.readIds.size || name !== 'rhino_native_run_python' || !partial)
      throw new Error('这份草稿只允许在核对原文档后补做一次。');
    if (empty) {
      const issue = emptyDraftCorrectionIssue(args.script, partial.evidence.missingMember, partial.evidence.missingName);
      if (issue) throw new Error(issue);
      emptyRetryOf = partial.evidence.toolCallId;
    } else repairOf = partial.evidence.toolCallId;
    repair.dispatched = context.toolCallId;
  }
  const send = (callId: string, params: Data) => request(conversationId, session, {
    action: 'call', callId, name: tool.rawName, args: params, ...(repairOf && { repairOf }), ...(emptyRetryOf && { emptyRetryOf }),
  });
  const viewport = tool.rawName === 'get_viewport_image';
  const viewRequest = session.viewRequest = Symbol();
  const draftView = !!modes;
  const canSimplify = viewport && tool.readOnly && !tool.destructive
    && !session.unknown && !session.simplifiedViewport && !repairOf
    && !/(?:不要|禁止|不用|无需|别)(?:再|自动)?(?:重试|修复|继续|补做)|失败就停|仅执行一次|\b(?:do not retry|stop on failure)\b/iu.test(context.userText);
  const revision = viewport && (tool.readOnly || draftView) ? undefined : Symbol();
  if (revision) {
    session.framingRevision = revision;
    session.framing = undefined;
  }
  if ((canSimplify || draftView) && session.framing && session.framing.messageId === context.messageId
    && supportsAssemblyBox(tool, args, context.userText)) {
    const framed = { ...args, ...session.framing.box };
    if (validateRhinoNativeArguments(tool, framed).valid) args = framed;
  }
  const retry = canSimplify ? Object.fromEntries(Object.entries(args)
    .filter(([key]) => !['target', 'cameraLocation', 'boxMin', 'boxMax', 'zoom'].includes(key))) : undefined;
  const fallback = retry && Object.keys(retry).length < Object.keys(args).length
    && validateRhinoNativeArguments(tool, retry).valid ? retry : undefined;
  let reply: Data, simplified = false;
  try {
    let rejectedCamera = false;
    const first = await send(context.toolCallId, args).catch(error => {
      // Older Native hosts reject this valid coordinate before dispatch.
      if (fallback && hasField(args, 'target') && String(error).replace(/^Error: /, '') === 'Rhino 目标和保存路径只能由原生工作件绑定') {
        rejectedCamera = true;
        return;
      }
      throw error;
    });
    if (fallback && (rejectedCamera || (first && viewportParameterError(first, session.target)))) {
      assertSession(conversationId, session);
      context.signal?.throwIfAborted();
      if (session.unknown || session.simplifiedViewport) throw new Error('本轮已停止自动重试视口。');
      simplified = session.simplifiedViewport = true;
      reply = await send('viewport-' + crypto.randomUUID(), fallback);
    } else if (first) reply = first;
    else throw new Error('未收到 Rhino 回执。');
  }
  catch (error) {
    if (!tool.readOnly && !draftView) session.unknown = true;
    if (simplified && !context.signal?.aborted)
      throw new Error('RHINO_VIEWPORT_RETRY_EXHAUSTED: 简化视口参数后仍未取得截图。' + String(error).slice(0, 400));
    throw error;
  }
  assertSession(conversationId, session);
  if (reply.target && !sameTarget(session.target, validateTarget(reply.target, session.mode))) {
    session.unknown = true;
    const documentOnly = sameTarget(session.target, { ...data(reply.target), documentId: session.target.documentId });
    throw Object.assign(new Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: Rhino 工具回执的文档身份不匹配。'), {
      officialTargetMismatch: documentOnly ? 'document' : 'binding',
    });
  }
  if (reply.outcome === 'unknown') {
    const reason = errorMessage(reply.error, 'Rhino 已接收操作，但结果尚未确认。');
    const detail = 'RHINO_NATIVE_OUTCOME_UNCONFIRMED: ' + reason;
    if (!tool.readOnly) {
      session.unknown = true;
      if (reply.target && reply.toolOutcome === 'completed' && !reply.inspectionFailed && !reply.writeBlocked
        && !reply.cancelled && !reply.reusedCompletedReceipt && data(reply.error).code === 'RHINO_CHECKPOINT_UNCONFIRMED') {
        session.inspection ??= {
          reason: checkpointExplanation(detail) ? '3DM 保存校验未通过。' + reason + (reason.endsWith('。') ? '' : '。') : '3DM 保存校验未通过。',
          before: snapshot(reply.beforeSnapshot, session.target)?.objectCount,
          after: snapshot(reply.afterSnapshot, session.target)?.objectCount,
        };
      }
    }
    // Preserve the original diagnostic verbatim for follow-up questions.
    throw new Error(detail);
  }
  if (!session.unknown && reply.target) {
    const inspection = RhinoInspectionFailure.fromReply(reply, data(reply.error).code, tool.readOnly);
    if (inspection) throw inspection;
  }
  if (reply.outcome === 'rejected') throw new RhinoNativeMcpToolError(errorMessage(reply.error, '官方 Rhino MCP 拒绝了操作。'));
  if (!reply.target) {
    session.unknown = true;
    throw new Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: 官方 MCP 终态缺少原文档身份。');
  }
  const result = data(reply.result);
  if (simplified && viewportParameterError(reply, session.target))
    throw new RhinoNativeMcpToolError('RHINO_VIEWPORT_RETRY_EXHAUSTED: 简化视口参数后截图参数仍被拒绝。');
  if (reply.outcome !== 'completed' || !Array.isArray(result.content)) {
    if (!emptyRetryOf && reply.outcome === 'completed' && reply.resultOmitted === true) return {
      source: 'rhino', documentId: session.target.documentId, officialMcp: true, officialTarget: session.target,
      content: '官方工具已执行并返回终态，输出超过显示限制。请读取当前状态；不要重复原操作。',
      resultOmitted: true, resultBytes: reply.resultBytes, resultHash: reply.resultHash, checkpoint: reply.checkpoint,
    };
    session.unknown = true;
    throw new Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: 官方 MCP 没有返回完整终态。');
  }
  const originalBlocks = result.content as Block[];
  // The installed official router wraps viewport MCP blocks in a JSON text
  // block. Decode that documented result shape only for this exact tool;
  // arbitrary Python stdout is never promoted to a visual observation.
  const blocks = viewport ? viewportBlocks(originalBlocks) : originalBlocks;
  const before = snapshot(reply.beforeSnapshot, session.target), after = snapshot(reply.afterSnapshot, session.target);
  const geometryVerification = before && after
    ? compareDocumentGeometrySnapshots(before, after, isRhinoClosedSolidRequest(context.userText)) : undefined;
  const csharp = name === 'rhino_native_run_csharp';
  const structured = data(result.structuredContent);
  const failedResult = result.isError === true || viewport && structured.isError === true
    || (csharp || name === 'rhino_native_run_python') && (structured.isError === true || !!structured.error || !!result.error);
  const failure = csharp ? csharpFailure(diagnosticBlocks(blocks), failedResult)
    : name === 'rhino_native_run_python' ? nativePythonFailure(diagnosticBlocks(blocks), failedResult)
    : failedResult ? blocks.filter(block => block.type === 'text').map(block => block.text || '').join('\n') || '官方 Rhino MCP 返回了工具失败回执。' : undefined;
  if (reply.writeBlocked === true || reply.inspectionFailed === true) session.unknown = true;
  if (emptyRetryOf && repair) {
    const saved = data(reply.checkpoint);
    const matches = (read: Data) => {
      if (!after || read.verified !== true || read.units !== repair.original.units || read.objectCount !== after.objectCount
        || !Array.isArray(read.objects) || read.objects.length !== after.objectCount) return false;
      const ids = new Set(read.objects.filter(item => item?.valid === true).map(item => item.id));
      return after.objects.every(item => ids.has(item.id));
    };
    if (failure || session.unknown || reply.emptyRetryVerified !== true || reply.error || reply.reusedCompletedReceipt
      || reply.emptyGeometryLayerCount !== partial?.evidence.emptyGeometryLayerCount
      || reply.mode !== 'draft' || reply.toolOutcome !== 'completed' || reply.resultOmitted || reply.cancelled || context.signal?.aborted
      || !before || !after || before.objectCount !== 0 || !after.objectCount || geometryVerification?.status !== 'passed'
      || before.units !== repair.original.units || before.units !== after.units || before.tolerance !== repair.original.tolerance
      || before.tolerance !== after.tolerance || !sameOfficialRhinoTarget(session.target, saved.target)
      || typeof reply.operationId !== 'string' || !reply.operationId || saved.operationId !== reply.operationId + ':checkpoint'
      || saved.mode !== 'draft' || saved.outcome !== 'completed' || saved.error || saved.checkpointFailed || saved.resultOmitted
      || !matches(data(reply.readback)) || !matches(data(saved.readback))) {
      session.unknown = true;
      throw new Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: 空几何草稿补做后未通过同一文档和 3DM 回读核验，请只读检查原工作件。');
    }
    repair.verifiedCount = after.objectCount;
  }
  const fileWarning = data(reply.checkpointWarning);
  const checkpointWarning = fileWarning.code === 'RHINO_CHECKPOINT_FILE_UNVERIFIED' && fileWarning.hostVerified === false
    ? { code: fileWarning.code, hostVerified: false, reportedBytes: fileWarning.reportedBytes, hostBytes: fileWarning.hostBytes,
        message: '原文档仍可操作。3DM 副本的磁盘数据与 Rhino 回执不一致，文件尚未核验。请根据实际对象和脚本结果继续任务，保留已有工作，不要重放脚本或宣称文件已交付。' }
    : undefined;
  if (failure) {
    if (failure.startsWith('RHINO_NATIVE_OUTCOME_UNCONFIRMED:')) session.unknown = true;
    const isolated = (name === 'rhino_native_run_python' || csharp) && !session.unknown
      && Object.keys(result).every(key => key === 'content' || key === 'isError')
      && (result.isError === undefined || result.isError === true);
    const diagnostic = isolated ? classifyOfficialRhinoFailure(originalBlocks) : undefined;
    const scriptFailed = isolated && hasOfficialScriptFailure(originalBlocks);
    const error = new RhinoNativeMcpToolError(diagnostic?.detail ?? (scriptFailed
      ? 'Rhino 明确返回脚本执行失败，没有附上异常说明。请结合文档核验结果，在内存中分步检查构造和断言，记录失败位置、输入和返回值，再调整脚本。'
      : failure));
    const layers = reply.emptyGeometryLayerCount;
    // The host can prove both clean identity and zero geometry for a lookup
    // error. Reserve the one-shot layer-preserving append for layer-only drafts.
    const layerProof = !csharp && diagnostic?.kind === 'lookup' && session.supportsEmptyRetry
      && (session.emptyRetryLayerCount === undefined || session.emptyRetryLayerCount === layers)
      && Number.isSafeInteger(layers) && Number(layers) > 0 && verifiedEmptyDraft(session, reply, before, after, true);
    // Native document observations, not the vocabulary of the exception,
    // determine whether the model can try a changed construction.
    const traceback = isConfirmedRhinoScriptFailure(error);
    const canCheckDraft = !partial && !tool.readOnly && !context.signal?.aborted && (scriptFailed || traceback)
      && geometryVerification?.status === 'no_geometry_change';
    const missing = canCheckDraft && layerProof && !reply.emptyDraftUnchanged
      && missingOfficialLookup(result, originalBlocks, args.script);
    if (missing && after && geometryVerification?.status === 'no_geometry_change') {
      const evidence: PartialWriteEvidence = { version: 1, toolCallId: context.toolCallId, documentId: session.target.documentId,
        beforeObjectCount: 0, afterObjectCount: 0, addedCount: 0, changedCount: 0, deletedCount: 0,
        emptyGeometryVerified: true, emptyGeometryLayerCount: Number(layers), ...missing };
      session.partialWrite = { messageId: context.messageId, evidence, diagnostic: failure,
        repair: { original: after, readIds: new Set<string>() } };
      throw Object.assign(new RhinoDocumentGeometryWriteError(error, { ...geometryVerification, writeFailed: true,
        documentWriteWasDispatched: true, emptyGeometryVerified: true }), { partialWriteEvidence: { ...evidence },
        ...(checkpointWarning && { checkpointWarning }) });
    }
    const emptyDraft = canCheckDraft && (!reply.emptyGeometryVerified || layerProof && session.emptyRetryLayerCount === undefined)
      && verifiedEmptyDraft(session, reply, before, after);
    let boundsCheck: DraftBoundsCheck | undefined;
    const unchanged = emptyDraft || (canCheckDraft && !reply.emptyGeometryVerified && !reply.emptyDraftUnchanged
      && before && after && verifiedUnchangedDraft(session, reply, before, after, check => {
        if (!boundsCheck || check.maxBoundsDelta > check.comparisonTolerance || check.maxBoundsDelta > boundsCheck.maxBoundsDelta)
          boundsCheck = check;
      }));
    const liveUnchanged = session.mode === 'live' && geometryVerification?.status === 'no_geometry_change';
    const verifiedLive = liveUnchanged && !partial && !tool.readOnly && !context.signal?.aborted
      && (scriptFailed || traceback) && before && after && verifiedUnchangedLive(session, reply, before, after);
    const failureError = geometryVerification && !session.unknown && (liveUnchanged ? verifiedLive : unchanged || traceback)
      ? new RhinoDocumentGeometryWriteError(error, { ...geometryVerification, writeFailed: true,
        documentWriteWasDispatched: true, ...(emptyDraft ? { verifiedEmptyDraft: true } : {}),
        ...(verifiedLive ? { unchangedLiveTarget: session.target } : {}),
        ...(unchanged ? { unchangedDraftTarget: session.target } : {}) }) : error;
    // The two independent document probes can show changes even if MCP has no traceback.
    // Keep these counts separate from geometryVerification, which controls acceptance and repairs.
    const checkpoint = data(reply.checkpoint);
    if (!partial && name === 'rhino_native_run_python' && !session.unknown && !tool.readOnly && geometryVerification?.documentChanged
      && reply.mode === session.mode && reply.toolOutcome === 'completed' && !reply.error && !reply.resultOmitted
      && !reply.reusedCompletedReceipt && !reply.emptyDraftUnchanged && !context.signal?.aborted
      && (!reply.checkpoint || checkpoint.outcome === 'completed' && !checkpoint.error && !checkpoint.checkpointFailed
        && sameTarget(session.target, data(checkpoint.target)))) {
      const { beforeObjectCount, afterObjectCount, addedCount, changedCount, deletedCount } = geometryVerification;
      const evidence: PartialWriteEvidence = {
        version: 1, toolCallId: context.toolCallId, documentId: session.target.documentId,
        beforeObjectCount, afterObjectCount, addedCount, changedCount, deletedCount,
      };
      const canAppend = (failedResult || diagnostic?.kind === 'constructor') && before && after
        && before.objectCount === 0 && after.objectCount > 0 && after.objectCount <= 100 && geometryVerification.status === 'passed'
        && before.units === after.units && !!after.units && before.tolerance === after.tolerance && after.tolerance > 0
        && verifiedDraftParts(session, reply, after);
      session.partialWrite = { messageId: context.messageId, evidence, diagnostic: diagnostic?.detail ?? (isConfirmedRhinoScriptFailure(error) ? failure : undefined),
        ...(canAppend && { repair: { original: after, readIds: new Set<string>() } }) };
      Object.assign(failureError, { partialWriteEvidence: { ...evidence } });
    }
    // Diagnostic numbers alone never authorize a write. Keep them separate
    // from the proof, including when the file disagrees with the live draft.
    if (boundsCheck) Object.assign(failureError, { draftBoundsCheck: boundsCheck });
    if (checkpointWarning) Object.assign(failureError, { checkpointWarning });
    // The native operation has ended even when its effect cannot be proved.
    // Bind this fact to the call, independently of the script's error text.
    // Never promote it to geometryVerification or an append-only permit.
    if ((name === 'rhino_native_run_python' || csharp) && !tool.readOnly && !unchanged && !verifiedLive
      && !session.unknown && !repair && !session.partialWrite?.repair && !context.signal?.aborted
      && reply.mode === session.mode && reply.toolOutcome === 'completed' && typeof reply.operationId === 'string'
      && reply.operationId.trim() && !reply.error && !reply.cancelled && !reply.outcomeUnknown
      && !reply.resultOmitted && !reply.reusedCompletedReceipt && !reply.checkpointFailed
      && (!reply.checkpoint || session.mode === 'draft' && isUnmodifiedEmptyCheckpoint(checkpoint)
        || checkpoint.outcome === 'completed'
        && checkpoint.operationId === reply.operationId + ':checkpoint' && sameTarget(session.target, data(checkpoint.target))
        && !checkpoint.error && !checkpoint.outcomeUnknown && !checkpoint.cancelled && !checkpoint.checkpointFailed
        && !checkpoint.inspectionFailed && !checkpoint.writeBlocked && !checkpoint.resultOmitted && !checkpoint.reusedCompletedReceipt)) {
      Object.assign(failureError, { terminalScriptFailure: {
        version: 1, toolCallId: context.toolCallId, target: session.target,
        documentState: geometryVerification?.documentChanged ? 'changed' : 'unverified',
        beforeObjectCount: before?.objectCount, afterObjectCount: after?.objectCount,
        addedCount: geometryVerification?.addedCount, changedCount: geometryVerification?.changedCount,
        deletedCount: geometryVerification?.deletedCount,
      } });
    }
    throw failureError;
  }
  if (repairOf && repair) {
    const g = geometryVerification;
    if (reply.repairVerified !== true || !g || g.status !== 'passed' || !g.addedCount || g.changedCount || g.deletedCount
      || !before || !after || before.objectCount !== repair.original.objectCount || !verifiedDraftParts(session, reply, after)
      || !repair.original.objects.every(p => before.objects.some(q => q.id === p.id && q.fingerprint === p.fingerprint))) {
      session.unknown = true;
      throw new Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: 未能核实补做后的零件和原有对象，请保留当前草稿。');
    }
    repair.verifiedCount = after.objectCount;
  }
  const observedBlocks = viewport ? blocks.map(block => block.type === 'text' && block.text
    ? { ...block, text: String(withoutViewportPixels(block.text)) } : block) : blocks;
  const shaded = observedBlocks.filter(block => block.type === 'image');
  if (modes && !repair && !partial && shaded.length === 1 && cleanViewport(reply, session.target)) {
    const current = () => !context.signal?.aborted && !session.unknown && active.get(conversationId) === session
      && session.viewRequest === viewRequest;
    const params = { ...(simplified ? fallback : args), displayMode: modes.rendered };
    const rendered = await optionalRenderedImage(send, params, session, current, context.signal);
    context.signal?.throwIfAborted();
    assertSession(conversationId, session);
    if (current() && rendered?.data && rendered.data.replace(/\s/g, '') !== shaded[0].data?.replace(/\s/g, '')) {
      observedBlocks.push(rendered, { type: 'text', text: 'Rhino viewport order: Shaded, Rendered.' });
    }
  }
  const observation = rhinoToolObservation(name, observedBlocks, session.target.documentId);
  if (viewport && !observation.viewportImageCount)
    throw new RhinoNativeMcpToolError((simplified ? 'RHINO_VIEWPORT_RETRY_EXHAUSTED: ' : '') + '未收到有效的 Rhino 视口图片，尚未核验外观。');
  if (repair && name === 'rhino_native_get_context' && tool.readOnly && !session.unknown && !reply.error
    && !reply.reusedCompletedReceipt && !reply.resultOmitted && !reply.inspectionFailed && !context.signal?.aborted) {
    if (empty) {
      let envelope: Data = {};
      try { envelope = data(JSON.parse(observation.content)); } catch { /* Missing inventory keeps the repair closed. */ }
      const payload = data(envelope.payload), document = data(payload.document);
      if (envelope.error || envelope.isError || payload.error || payload.isError || document.error || document.isError
        || document.objectCount !== (repair.verifiedCount ?? 0) || document.layerCount !== partial.evidence.emptyGeometryLayerCount) {
        session.unknown = true;
        throw new Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: 原草稿的对象或图层数量与回执不一致，未能核实补做条件。');
      }
    }
    repair.readIds.add(context.toolCallId);
  }
  if (revision && revision === session.framingRevision && !tool.readOnly && !context.signal?.aborted
    && session.mode === 'draft' && session.target.owned && context.messageId && !reply.cancelled
    && before && after && before.units === after.units && geometryVerification?.status === 'passed'
    && verifiedDraftParts(session, reply, after)) {
    const box = assemblyBox(after);
    if (box) session.framing = { messageId: context.messageId, box };
  }
  // A script may catch a failed construction and return normally before adding
  // anything. Keep its stdout for diagnosis. Only independent host evidence can
  // authorize another attempt, never text printed by the script.
  let proof: Data | undefined = geometryVerification;
  if (!partial && !tool.readOnly && !context.signal?.aborted && session.mode === 'draft' && session.target.owned
    && before && after && geometryVerification?.status === 'no_geometry_change'
    && hasExplicitRhinoGeometryMutation(name, args)) {
    const empty = !reply.emptyGeometryVerified && verifiedEmptyDraft(session, reply, before, after);
    if (empty || (!reply.emptyGeometryVerified && !reply.emptyDraftUnchanged && verifiedUnchangedDraft(session, reply, before, after))) {
      proof = { ...geometryVerification, attemptedMutationUnchanged: true, unchangedDraftTarget: session.target,
        ...(empty && { verifiedEmptyDraft: true }) };
    }
  }
  if (session.unknown && diagnosisTools.has(tool.rawName) && !reply.error && !reply.reusedCompletedReceipt
    && !reply.resultOmitted && !reply.inspectionFailed && !reply.cancelled && !context.signal?.aborted) {
    rememberInspection(session, tool.rawName, observation.content);
  }
  return { ...observation, officialMcp: true, officialTarget: session.target, operationId: reply.operationId,
    ...(checkpointWarning && { checkpointWarning }),
    ...(tool.rawName === 'get_context' && result.modelSettings ? { modelSettings: result.modelSettings } : {}),
    ...(session.unknown && { inspectionOnly: inspectionOnly(session) }),
    ...(simplified && { viewportRetry: { reason: 'camera_arguments', usedDefaultFraming: true } }),
    ...(repairOf && { repairOf, repairVerified: true }),
    ...(emptyRetryOf && { emptyRetryOf, emptyRetryVerified: true }),
    nativeResult: viewport ? withoutViewportPixels(result) : { ...result, content: blocks.map(block => block.type === 'image' ? { type: 'image', mimeType: block.mimeType, pixelsOmitted: true } : block) },
    ...(reply.checkpoint ? { checkpoint: reply.checkpoint } : {}), ...(proof ? { geometryVerification: proof } : {}) };
}
function validViewportImage(block: Block) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(block.mimeType || '') || typeof block.data !== 'string') return false;
  const encoded = block.data.replace(/[\r\n\t ]/g, '');
  if (!encoded || encoded.length > 3_300_000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return false;
  try {
    const bytes = atob(encoded);
    if (bytes.length < 24) return false;
    if (block.mimeType === 'image/png') return bytes.startsWith('\x89PNG\r\n\x1a\n') && bytes.slice(12, 16) === 'IHDR';
    if (block.mimeType === 'image/jpeg') return bytes.startsWith('\xff\xd8\xff') && bytes.endsWith('\xff\xd9');
    return bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP';
  } catch { return false; }
}
function viewportBlocks(blocks: Block[], depth = 0): Block[] {
  if (depth > 3) return [];
  return blocks.flatMap(block => {
    if (block.type === 'image') return validViewportImage(block) ? [block] : [];
    if (block.type === 'text' && block.text) {
      let inner: Data | undefined;
      try { inner = data(JSON.parse(block.text)); } catch { /* Retain ordinary viewport metadata text. */ }
      if (inner?.isError === true || data(inner?.structuredContent).isError === true)
        throw new RhinoNativeMcpToolError('官方 Rhino MCP 视口回执标记为失败，不能作为观察结果。');
      if (Array.isArray(inner?.content)) return viewportBlocks(inner.content, depth + 1);
    }
    return [block];
  });
}
function withoutViewportPixels(value: unknown, depth = 0): unknown {
  if (depth > 10) return { omitted: 'Viewport metadata nesting limit' };
  if (Array.isArray(value)) return value.map(item => withoutViewportPixels(item, depth + 1));
  if (value && typeof value === 'object') {
    const record = data(value);
    if (record.type === 'image') return { type: 'image', mimeType: record.mimeType, pixelsOmitted: true };
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, withoutViewportPixels(item, depth + 1)]));
  }
  if (typeof value === 'string') {
    try {
      const decoded = JSON.parse(value);
      if (decoded && typeof decoded === 'object') return JSON.stringify(withoutViewportPixels(decoded, depth + 1));
    } catch { /* Ordinary text is stored as text. */ }
  }
  return value;
}
function errorMessage(value: unknown, fallback: string) {
  return typeof value === 'string' ? value : typeof data(value).message === 'string' ? String(data(value).message) : fallback;
}
// The official C# router can return a failed payload in a successful MCP call.
// Treat stdout as data. Only a separate, isolated terminal reply can grant recovery.
function csharpFailure(blocks: Array<{ type: string; text?: string }>, failed: boolean) {
  for (const block of blocks) {
    if (!block.text) continue;
    try {
      const result = data(JSON.parse(block.text));
      if (result.error || result.isError === true || typeof result.stderr === 'string' && result.stderr.trim()) failed = true;
    } catch { /* Plain progress text is not a failure receipt. */ }
  }
  if (failed) return 'Rhino C# 脚本执行失败，请检查同一文档的当前状态。';
}

function diagnosticBlocks(blocks: Array<{ type: string; text?: string }>) {
  const decoded = [...blocks];
  const visit = (value: unknown, depth = 0) => {
    if (depth > 8 || decoded.length > 64) return;
    if (Array.isArray(value)) { value.slice(0, 64).forEach(item => visit(item, depth + 1)); return; }
    if (typeof value === 'string') {
      try { visit(JSON.parse(value), depth + 1); } catch { /* Only decode real JSON envelopes. */ }
      return;
    }
    const record = data(value);
    if (record.type === 'text' && typeof record.text === 'string') decoded.push({ type: 'text', text: record.text });
    if (record.isError === true || typeof record.stdout === 'string' || typeof record.stderr === 'string' || typeof record.error === 'string') {
      let stderr = record.stderr;
      // Older official routers double-escape script diagnostic streams. This
      // projection decodes one complete JSON-string layer in stderr only;
      // ordinary stdout and the Native raw receipt are kept verbatim.
      if (typeof stderr === 'string' && !stderr.includes('\n') && /\\(?:n|r|u[0-9a-fA-F]{4})/.test(stderr)) {
        try { stderr = JSON.parse('"' + stderr + '"'); } catch { /* Mixed literal text stays intact. */ }
      }
      decoded.push({ type: 'text', text: JSON.stringify({ ...record, stderr }) });
    }
    for (const key of ['payload', 'result', 'content', 'text', 'structuredContent']) if (record[key] != null) visit(record[key], depth + 1);
  };
  for (const block of blocks) if (block.type === 'text' && block.text) {
    try { visit(JSON.parse(block.text)); } catch { /* Ordinary text remains intact. */ }
  }
  return decoded;
}
