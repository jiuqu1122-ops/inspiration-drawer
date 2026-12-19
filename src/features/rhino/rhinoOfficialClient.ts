import { invoke } from '@tauri-apps/api/core';
import type { ChatToolExecutionContext } from '../chat/model/chatTypes';
import { rhinoNativeFunctionName } from './rhinoClient';
import { compareDocumentGeometrySnapshots, RhinoDocumentGeometryWriteError, type DocumentGeometrySnapshot } from './rhinoDocumentGeometry';
import { nativePythonFailure, officialRhinoGeometryFailure, RHINO_CIRCLE_PLANE_FAILURE } from './rhinoErrorDiagnostic';
import { rhinoToolObservation } from './rhinoGhSafety';
import { RhinoInspectionFailure } from './rhinoInspectionFailure';
import { buildOfficialRhinoAgentInstruction } from './rhinoOfficialAgent';
import { lockRhinoCanvas, registerRhinoNativeTools, type RhinoNativeTool } from './rhinoProtocol';
import { isRhinoClosedSolidRequest, isRhinoDocumentWriteRequest, selectedRhinoDocumentName } from './rhinoRequestIntent';
import { isConfirmedRhinoScriptFailure, RhinoNativeMcpToolError } from './rhinoScriptPreflight';
import { getRhinoNativeWorkflowPhase, validateRhinoNativeArguments } from './rhinoWorkflow';

type Data = Record<string, unknown>;
type Mode = 'draft' | 'live';
type OfficialTarget = { transport: 'official-mcp'; slotId: string; pid: number; port: number; documentId: number; processToken: string; owned: boolean; version: string };
type RawTool = { name: string; description?: string; inputSchema: Data; annotations?: Data };
type Block = { type: string; text?: string; data?: string; mimeType?: string };
type PartialWriteEvidence = {
  version: 1; toolCallId: string; documentId: number; beforeObjectCount: number; afterObjectCount: number;
  addedCount: number; changedCount: number; deletedCount: number;
};
type DraftRepair = {
  original: DocumentGeometrySnapshot;
  readIds: Set<string>;
  dispatched?: string;
  verifiedCount?: number;
};
type Session = { workspaceId: string; canvasId: string; mode: Mode; accountId: string; target: OfficialTarget; tools: RhinoNativeTool[]; unknown: boolean;
  supportsRepair: boolean;
  partialWrite?: { messageId: string; evidence: PartialWriteEvidence; diagnostic?: string; repair?: DraftRepair } };
const active = new Map<string, Session>();
type Workspace = { workspaceId: string; mode: Mode; accountId?: string };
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
        ...(validAccount(saved.accountId) && { accountId: saved.accountId }) };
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
export const hasOfficialRhinoTurn = (conversation: string) => active.has(conversation);
export function awaitingDraftAppend(conversationId?: string, messageId?: string) {
  const partial = conversationId ? active.get(conversationId)?.partialWrite : undefined;
  return !!partial?.repair && partial.messageId === messageId && !partial.repair.dispatched && partial.repair.readIds.size > 0;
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
const routingFields = ['slot', 'slotId', 'pid', 'port', 'documentId', 'processToken', 'routerPath', 'home', 'workingDirectory'];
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
    for (const field of routingFields) delete properties[field];
    if (schema.properties) schema.properties = properties;
    if (Array.isArray(schema.required)) schema.required = schema.required.filter(field => !routingFields.includes(String(field)));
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
  options: { mode: Mode; requestedMajor?: 8 | 9; useExistingWorkspace?: boolean }) {
  if (active.has(conversationId)) throw new Error('这段 Rhino 对话已有任务在运行。');
  const saved = savedWorkspace(conversationId, canvasId);
  if (saved && saved.mode !== options.mode) throw new Error('请使用新对话切换 Rhino 建模目标，原工作件会保留。');
  if (options.useExistingWorkspace && !saved) throw new Error('找不到此对话的官方 Rhino 工作件，请打开原对话。');
  const workspaceId = saved?.workspaceId || crypto.randomUUID();
  const unlock = lockRhinoCanvas(`rhino-official:${conversationId}:${workspaceId}`);
  let session: Session | undefined;
  try {
    const key = workspaceKey(conversationId, canvasId);
    const result = await invoke<Data>('desktop_rhino_official_mcp', { conversationId, workspaceId,
      ...(saved?.accountId && { expectedAccountId: saved.accountId }),
      request: { action: 'prepare', mode: options.mode, ...(options.requestedMajor && { requestedMajor: options.requestedMajor }),
        ...(selectedRhinoDocumentName(userText) && { documentName: selectedRhinoDocumentName(userText) }),
        useExistingWorkspace: !!saved || options.useExistingWorkspace === true } }).catch(async error => {
      // Native may have already persisted a target before get_context or the
      // catalog failed. Inspect only the original ID, never dispatch another prepare.
      if (!saved) {
        const state = await invoke<Data>('desktop_rhino_official_mcp', { conversationId, workspaceId,
          request: { action: 'inspect' } }).catch(() => undefined);
        if (state?.mode === options.mode && validAccount(state.accountId) && (state.target || state.pending))
          rememberWorkspace(key, { workspaceId, mode: options.mode, accountId: state.accountId });
      }
      throw error;
    });
    if (!validAccount(result.accountId) || (saved?.accountId && result.accountId !== saved.accountId) || result.mode !== options.mode)
      throw new Error('官方 Rhino MCP 返回的账户或目标类型不匹配。');
    const target = validateTarget(result.target, options.mode);
    if (options.requestedMajor && Number(target.version.split('.')[0]) !== options.requestedMajor)
      throw new Error(`请求指定了 Rhino ${options.requestedMajor}，当前官方 MCP 版本不匹配。`);
    // Preserve admission even if the current UI permission cannot run scripts;
    // the next turn must reuse this workpiece instead of opening another Rhino.
    rememberWorkspace(key, { workspaceId, mode: options.mode, accountId: result.accountId });
    if (result.requiresFullPermission === true && (isRhinoDocumentWriteRequest(userText) || options.mode === 'draft' && !options.useExistingWorkspace))
      throw new Error('官方 Rhino 脚本可以操作本机，需要此会话的完全权限。请在输入框切换权限后重试；本轮尚未请求模型或执行建模。');
    const tools = modelTools(result.tools, options.mode);
    if (!tools.length) throw new Error('目标 Rhino 没有开放可用的官方 MCP 工具。');
    session = { workspaceId, canvasId, mode: options.mode, accountId: result.accountId, target, tools, unknown: false,
      supportsRepair: result.partialRepairVersion === 1 && options.mode === 'draft' && target.owned };
    active.set(conversationId, session);
    registerRhinoNativeTools(conversationId, tools);
    const current = session;
    const identity = data(data(result.context).identity);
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

// A short router error has no traceback. Only the host's independent probes
// and Native-verified checkpoint can establish an unchanged empty workpiece.
function verifiedEmptyDraft(session: Session, reply: Data, before?: DocumentGeometrySnapshot, after?: DocumentGeometrySnapshot) {
  if (session.mode !== 'draft' || !session.target.owned || session.unknown || reply.mode !== 'draft'
    || reply.toolOutcome !== 'completed' || reply.emptyDraftUnchanged !== true || reply.error || reply.resultOmitted
    || reply.inspectionFailed || reply.writeBlocked || !before || !after || before.objectCount !== 0 || after.objectCount !== 0
    || !before.units || before.units !== after.units || !(before.tolerance > 0) || before.tolerance !== after.tolerance) return false;
  const cp = data(reply.checkpoint), source = data(cp.sourceState);
  const emptyReadback = (read: Data) => read.verified === true && read.units === before.units
    && read.objectCount === 0 && Array.isArray(read.objects) && read.objects.length === 0;
  return typeof reply.operationId === 'string' && !!reply.operationId && cp.operationId === reply.operationId + ':checkpoint'
    && cp.outcome === 'completed' && cp.mode === 'draft' && !cp.checkpointFailed && !cp.error && !cp.resultOmitted
    && sameTarget(session.target, data(cp.target)) && source.pid === session.target.pid
    && source.processToken === session.target.processToken && source.documentId === session.target.documentId
    && source.pathPreserved === true && source.pathBefore === '' && source.pathAfter === ''
    && source.modifiedPreserved === true && source.modifiedBefore === false && source.modifiedAfter === false
    && emptyReadback(data(cp.readback)) && emptyReadback(data(reply.readback));
}

function verifiedDraftParts(session: Session, reply: Data, after: DocumentGeometrySnapshot) {
  const cp = data(reply.checkpoint), source = data(cp.sourceState);
  const ids = new Set(after.objects.map(p => p.id));
  const validRead = (read: Data) => read.verified === true && read.units === after.units && read.objectCount === after.objectCount
    && Array.isArray(read.objects) && read.objects.length === ids.size
    && new Set(read.objects.map(p => p?.id)).size === ids.size && read.objects.every(p =>
      p?.valid === true && p.closed === true && Number.isFinite(p.volume) && p.volume > 0 && ids.has(p.id));
  const point = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  return session.supportsRepair && reply.mode === 'draft' && reply.toolOutcome === 'completed' && !reply.reusedCompletedReceipt
    && !reply.error && !reply.resultOmitted && !reply.inspectionFailed && !reply.writeBlocked && !session.unknown
    && typeof reply.operationId === 'string' && !!reply.operationId && cp.operationId === reply.operationId + ':checkpoint'
    && cp.mode === 'draft' && cp.outcome === 'completed' && !cp.error && !cp.checkpointFailed && !cp.resultOmitted
    && sameTarget(session.target, data(cp.target)) && source.pid === session.target.pid && source.processToken === session.target.processToken
    && source.documentId === session.target.documentId && source.pathPreserved === true && source.pathBefore === '' && source.pathAfter === ''
    && source.modifiedPreserved === true && typeof source.modifiedBefore === 'boolean' && source.modifiedBefore === source.modifiedAfter
    && after.objects.every(p => uuid.test(String(p.id)) && p.geometryType === 'Rhino.Geometry.Brep' && !!p.fingerprint && p.valid === true && p.bboxValid === true
      && p.isValid === true && p.isSolid === true && p.solidOrientation === 'Outward' && point(p.min) && point(p.max))
    && validRead(data(cp.readback)) && validRead(data(reply.readback));
}

export async function executeOfficialRhinoTool(conversationId: string, canvasId: string, name: string, args: Data, context: ChatToolExecutionContext): Promise<Data> {
  const session = active.get(conversationId);
  if (!session || session.canvasId !== canvasId) throw new Error('官方 Rhino 工具没有匹配的会话和画布。');
  const tool = session.tools.find(tool => tool.name === name);
  if (!tool?.rawName) throw new Error('该工具不在当前文档的官方 MCP 目录中。');
  if (routingFields.some(field => Object.prototype.hasOwnProperty.call(args, field))) throw new Error('工具参数不能修改原生进程或文档绑定。');
  const validation = validateRhinoNativeArguments(tool, args);
  if (!validation.valid) throw new Error(validation.message);
  if (!context.toolCallId) throw new Error('官方 Rhino 工具缺少本轮执行标识，操作未发送。');
  if (session.unknown && !tool.readOnly) throw new Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: 原操作尚未确认，本回合只允许检查。');
  context.signal?.throwIfAborted();
  const partial = session.partialWrite;
  const repair = partial?.messageId === context.messageId ? partial.repair : undefined;
  // The binding travels outside model arguments. Native resolves the failed
  // operation from its own store and checks the snapshot again before editing.
  let repairOf: string | undefined;
  if (repair && !tool.readOnly && !repair.verifiedCount) {
    if (repair.dispatched || !repair.readIds.size || name !== 'rhino_native_run_python' || !partial)
      throw new Error('这份草稿只允许在核对原文档后补做一次。');
    repairOf = partial.evidence.toolCallId;
    repair.dispatched = context.toolCallId;
  }
  let reply: Data;
  try { reply = await request(conversationId, session, { action: 'call', callId: context.toolCallId, name: tool.rawName, args,
    ...(repairOf && { repairOf }) }); }
  catch (error) {
    if (!tool.readOnly) session.unknown = true;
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
    if (!tool.readOnly) session.unknown = true;
    throw new Error('RHINO_NATIVE_OUTCOME_UNCONFIRMED: ' + errorMessage(reply.error, 'Rhino 已接收操作，但结果尚未确认。'));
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
  const viewport = tool.rawName === 'get_viewport_image';
  const blocks = viewport ? viewportBlocks(originalBlocks) : originalBlocks;
  const before = snapshot(reply.beforeSnapshot, session.target), after = snapshot(reply.afterSnapshot, session.target);
  const geometryVerification = before && after
    ? compareDocumentGeometrySnapshots(before, after, isRhinoClosedSolidRequest(context.userText)) : undefined;
  const failedResult = result.isError === true || viewport && data(result.structuredContent).isError === true;
  const failure = name === 'rhino_native_run_python' ? nativePythonFailure(diagnosticBlocks(blocks), failedResult)
    : failedResult ? blocks.filter(block => block.type === 'text').map(block => block.text || '').join('\n') || '官方 Rhino MCP 返回了工具失败回执。' : undefined;
  if (reply.writeBlocked === true || reply.inspectionFailed === true) session.unknown = true;
  if (failure) {
    if (failure.startsWith('RHINO_NATIVE_OUTCOME_UNCONFIRMED:')) session.unknown = true;
    const diagnostic = name === 'rhino_native_run_python' && !session.unknown
      && Object.keys(result).every(key => key === 'content' || key === 'isError')
      ? officialRhinoGeometryFailure(originalBlocks) : undefined;
    const error = new RhinoNativeMcpToolError(diagnostic ?? failure);
    // The fixed constructor diagnostic is display-only. It must never authorize a repair.
    const emptyDraft = diagnostic && diagnostic !== RHINO_CIRCLE_PLANE_FAILURE && verifiedEmptyDraft(session, reply, before, after);
    const failureError = geometryVerification && !session.unknown && (emptyDraft || isConfirmedRhinoScriptFailure(error))
      ? new RhinoDocumentGeometryWriteError(error, { ...geometryVerification, writeFailed: true,
        documentWriteWasDispatched: true, ...(emptyDraft ? { verifiedEmptyDraft: true } : {}) }) : error;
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
      const canAppend = (failedResult || diagnostic === RHINO_CIRCLE_PLANE_FAILURE) && before && after
        && before.objectCount === 0 && after.objectCount > 0 && after.objectCount <= 100 && geometryVerification.status === 'passed'
        && before.units === after.units && !!after.units && before.tolerance === after.tolerance && after.tolerance > 0
        && verifiedDraftParts(session, reply, after);
      session.partialWrite = { messageId: context.messageId, evidence, diagnostic: diagnostic ?? (isConfirmedRhinoScriptFailure(error) ? failure : undefined),
        ...(canAppend && { repair: { original: after, readIds: new Set<string>() } }) };
      Object.assign(failureError, { partialWriteEvidence: { ...evidence } });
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
  const observation = rhinoToolObservation(name, observedBlocks, session.target.documentId);
  if (repair && name === 'rhino_native_get_context' && tool.readOnly && !session.unknown && !reply.error
    && !reply.reusedCompletedReceipt && !reply.resultOmitted && !reply.inspectionFailed && !context.signal?.aborted)
    repair.readIds.add(context.toolCallId);
  return { ...observation, officialMcp: true, officialTarget: session.target, operationId: reply.operationId,
    ...(repairOf && { repairOf, repairVerified: true }),
    nativeResult: viewport ? withoutViewportPixels(result) : { ...result, content: blocks.map(block => block.type === 'image' ? { type: 'image', mimeType: block.mimeType, pixelsOmitted: true } : block) },
    ...(reply.checkpoint ? { checkpoint: reply.checkpoint } : {}), ...(geometryVerification ? { geometryVerification } : {}) };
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
