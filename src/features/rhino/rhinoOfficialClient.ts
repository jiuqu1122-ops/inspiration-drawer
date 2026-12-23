import { FullPermissionRequired } from '../chat/runtime/chatWorkspace';
import { invoke } from '@tauri-apps/api/core';
import type { ChatToolExecutionContext } from '../chat/model/chatTypes';
import type { RhinoMotionPlan } from './rhinoMotionPlan';
import { rhinoNativeFunctionName } from './rhinoClient';
import { compareDocumentGeometrySnapshots, hasExplicitRhinoGeometryMutation, RhinoDocumentGeometryWriteError, type DocumentGeometrySnapshot } from './rhinoDocumentGeometry';
import { classifyOfficialRhinoFailure, hasOfficialScriptFailure, nativePythonFailure } from './rhinoErrorDiagnostic';
import { rhinoToolObservation } from './rhinoGhSafety';
import { RhinoInspectionFailure } from './rhinoInspectionFailure';
import { buildOfficialRhinoAgentInstruction } from './rhinoOfficialAgent';
import { checkpointExplanation } from './rhinoWriteFollowUp';
import { lockRhinoCanvas, registerRhinoNativeTools, type RhinoNativeTool } from './rhinoProtocol';
import { isRhinoClosedSolidRequest, isRhinoDocumentWriteRequest, selectedRhinoDocumentName } from './rhinoRequestIntent';
import { isConfirmedRhinoScriptFailure, RhinoNativeMcpToolError } from './rhinoScriptPreflight';
import { getRhinoNativeWorkflowPhase, isRhinoCameraTool, officialRhinoPrivateFields, validateRhinoNativeArguments } from './rhinoWorkflow';

type Data = Record<string, unknown>;
type Mode = 'draft' | 'live';
type OfficialTarget = { transport: 'official-mcp'; slotId: string; pid: number; port: number; documentId: number; processToken: string; owned: boolean; version: string };
type RawTool = { name: string; description?: string; inputSchema: Data; annotations?: Data };
type Block = { type: string; text?: string; data?: string; mimeType?: string };
type PartialWriteEvidence = {
  version: 1; toolCallId: string; documentId: number; beforeObjectCount: number; afterObjectCount: number;
  addedCount: number; changedCount: number; deletedCount: number;
};
type Session = { workspaceId: string; canvasId: string; mode: Mode; accountId: string; target: OfficialTarget; tools: RhinoNativeTool[]; unknown: boolean;
  identityLost?: boolean;
  inspection?: { reason?: string; before?: number; after?: number; current?: number; listed?: number };
  supportsRepair: boolean;
};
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
    session = { workspaceId, canvasId, mode: options.mode, accountId: result.accountId, target, tools, unknown: false,
      supportsRepair: result.partialRepairVersion === 1 && options.mode === 'draft' && target.owned };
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
    '可用 get_context、list_objects、get_selection 核对原文档。',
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
  if (session.identityLost && !diagnosisTools.has(tool.rawName)) {
    throw Object.assign(new Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: 文档身份不匹配，只允许检查原文档。'), { dispatched: false });
  }
  const validation = validateRhinoNativeArguments(tool, args);
  if (!validation.valid) throw new Error(validation.message);
  if (!context.toolCallId) throw new Error('官方 Rhino 工具缺少本轮执行标识，操作未发送。');
  context.signal?.throwIfAborted();
  const viewport = tool.rawName === 'get_viewport_image';
  // The native document lease is authoritative for operations still in flight.
  // Never resend a failed call or substitute a different viewport request here.
  const reply = await request(conversationId, session, {
    action: 'call', callId: context.toolCallId, name: tool.rawName, args,
  });
  assertSession(conversationId, session);
  if (reply.target && !sameTarget(session.target, validateTarget(reply.target, session.mode))) {
    session.identityLost = session.unknown = true;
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
  if ((!tool.readOnly || session.identityLost && diagnosisTools.has(tool.rawName) && !reply.reusedCompletedReceipt && !reply.error && !data(reply.result).isError && Array.isArray(data(reply.result).content)) && reply.outcome === 'completed' && reply.target && !reply.writeBlocked && !reply.inspectionFailed) {
    session.identityLost = session.unknown = false;
    session.inspection = undefined;
  }
  if (reply.target) {
    const inspection = RhinoInspectionFailure.fromReply(reply, data(reply.error).code, tool.readOnly);
    if (inspection) throw inspection;
  }
  if (reply.outcome === 'rejected') throw new RhinoNativeMcpToolError(errorMessage(reply.error, '官方 Rhino MCP 拒绝了操作。'));
  if (!reply.target) {
    session.identityLost = session.unknown = true;
    throw new Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: 官方 MCP 终态缺少原文档身份。');
  }
  const result = data(reply.result);
  if (reply.outcome !== 'completed' || !Array.isArray(result.content)) {
    if (reply.outcome === 'completed' && reply.resultOmitted === true) return {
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
  const fileWarning = data(reply.checkpointWarning);
  const checkpointWarning = fileWarning.code === 'RHINO_CHECKPOINT_FILE_UNVERIFIED' && fileWarning.hostVerified === false
    ? { code: fileWarning.code, hostVerified: false, reportedBytes: fileWarning.reportedBytes, hostBytes: fileWarning.hostBytes,
        message: '原文档仍可操作。3DM 副本的磁盘数据与 Rhino 回执不一致，文件尚未核验。请根据实际对象和脚本结果继续任务，保留已有工作，不要重放脚本或宣称文件已交付。' }
    : undefined;
  if (failure) {
    const isolated = (name === 'rhino_native_run_python' || csharp) && !session.unknown
      && Object.keys(result).every(key => key === 'content' || key === 'isError')
      && (result.isError === undefined || result.isError === true);
    const diagnostic = isolated ? classifyOfficialRhinoFailure(originalBlocks) : undefined;
    const scriptFailed = isolated && hasOfficialScriptFailure(originalBlocks);
    const error = new RhinoNativeMcpToolError(diagnostic?.detail ?? (scriptFailed
      ? 'Rhino 明确返回脚本执行失败，没有附上异常说明。'
      : failure));
    const traceback = isConfirmedRhinoScriptFailure(error);
    const canCheckDraft = !tool.readOnly && !context.signal?.aborted && (scriptFailed || traceback)
      && geometryVerification?.status === 'no_geometry_change';
    const emptyDraft = canCheckDraft && (!reply.emptyGeometryVerified || (Number.isSafeInteger(reply.emptyGeometryLayerCount) && Number(reply.emptyGeometryLayerCount) > 0)) && verifiedEmptyDraft(session, reply, before, after);
    let boundsCheck: DraftBoundsCheck | undefined;
    const unchanged = emptyDraft || (canCheckDraft && !reply.emptyGeometryVerified && !reply.emptyDraftUnchanged
      && before && after && verifiedUnchangedDraft(session, reply, before, after, check => {
        if (!boundsCheck || check.maxBoundsDelta > check.comparisonTolerance || check.maxBoundsDelta > boundsCheck.maxBoundsDelta)
          boundsCheck = check;
      }));
    const liveUnchanged = session.mode === 'live' && geometryVerification?.status === 'no_geometry_change';
    const verifiedLive = liveUnchanged && !tool.readOnly && !context.signal?.aborted
      && (scriptFailed || traceback) && before && after && verifiedUnchangedLive(session, reply, before, after);
    const failureError = geometryVerification && !session.unknown && (liveUnchanged ? verifiedLive : unchanged || traceback)
      ? new RhinoDocumentGeometryWriteError(error, { ...geometryVerification, writeFailed: true,
        documentWriteWasDispatched: true, ...(emptyDraft ? { verifiedEmptyDraft: true } : {}),
        ...(verifiedLive ? { unchangedLiveTarget: session.target } : {}),
        ...(unchanged ? { unchangedDraftTarget: session.target } : {}) }) : error;
    // The two independent document probes can show changes even if MCP has no traceback.
    const checkpoint = data(reply.checkpoint);
    if ((name === 'rhino_native_run_python' || csharp) && !session.unknown && !tool.readOnly && geometryVerification?.documentChanged
      && reply.mode === session.mode && reply.toolOutcome === 'completed' && !reply.error && !reply.resultOmitted
      && !reply.reusedCompletedReceipt && !reply.emptyDraftUnchanged && !context.signal?.aborted
      && (!reply.checkpoint || checkpoint.outcome === 'completed' && !checkpoint.error && !checkpoint.checkpointFailed
        && sameTarget(session.target, data(checkpoint.target)))) {
      const { beforeObjectCount, afterObjectCount, addedCount, changedCount, deletedCount } = geometryVerification;
      const evidence: PartialWriteEvidence = {
        version: 1, toolCallId: context.toolCallId, documentId: session.target.documentId,
        beforeObjectCount, afterObjectCount, addedCount, changedCount, deletedCount,
      };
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
      && !session.unknown && !context.signal?.aborted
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
  const observedBlocks = viewport ? blocks.map(block => block.type === 'text' && block.text
    ? { ...block, text: String(withoutViewportPixels(block.text)) } : block) : blocks;
  const observation = rhinoToolObservation(name, observedBlocks, session.target.documentId);
  if (viewport && !observation.viewportImageCount)
    throw new RhinoNativeMcpToolError('未收到有效的 Rhino 视口图片，尚未核验外观。');
  let proof: Data | undefined = geometryVerification;
  if (!tool.readOnly && !context.signal?.aborted && session.mode === 'draft' && session.target.owned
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
