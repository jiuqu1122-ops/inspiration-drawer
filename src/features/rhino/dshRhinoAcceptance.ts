import type { ChatToolCall } from '../chat/model/chatTypes';
import { supportsRhinoInputs, withRhinoInputs } from './rhinoOfficialInputs';
import { isRhinoUnconfirmedWriteFailure, isUnchangedRhinoFailureReplay } from './rhinoFailureRecovery';
import { RHINO_INSPECTION_FAILURE } from './rhinoInspectionFailure';
import { hasExplicitRhinoGeometryMutation } from './rhinoDocumentGeometry';
import { isRhinoViewportObservationTool } from './rhinoGhSafety';
import { getRhinoNativeTool, isRhinoReadTool } from './rhinoProtocol';
import { bindSubmittedRhinoVisualReview, rhinoReferenceFidelityAssessmentTool, RHINO_REFERENCE_FIDELITY_ASSESSMENT_TOOL } from './rhinoVisualFidelity';
import { getRhinoNativeWorkflowPhase } from './rhinoWorkflow';
import { buildOfficialRhinoAgentInstruction, buildRhinoPanelAgentInstruction } from './rhinoOfficialAgent';
import { sameOfficialRhinoTarget } from './rhinoOfficialClient';
import { hasOfficialRhinoBuild } from './rhinoPendingDelivery';

/** The caller owns the bound conversation and supplies this assistant message's local calls in dispatch order. */
export interface DshRhinoTurn {
  conversationId: string;
  messageId: string;
  calls: readonly ChatToolCall[];
  userText: string;
  hasReferenceImage: boolean;
  resumedRevisionId?: string;
  officialDocumentId?: number;
}

type Data = Record<string, unknown>;
const record = (value: unknown): Data => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
function parse(json?: string | null): Data {
  try { return record(JSON.parse(json || '')); } catch { return {}; }
}
const receipt = (call: ChatToolCall) => parse(call.resultJson);
const argsOf = (call: ChatToolCall) => parse(call.argumentsJson);
const isRhino = (name: string) => name.startsWith('rhino_');
const headless = 'rhino_native_headless_build';
const draftScript = 'rhino_native_run_python';
const officialDraftScript = (name: string) => name === draftScript || name === 'rhino_native_run_csharp';
const script = (name: string) => /^rhino_native_run_(?:python|csharp|command)$/.test(name);
const officialViewport = 'rhino_native_get_viewport_image';
const internalReview = RHINO_REFERENCE_FIDELITY_ASSESSMENT_TOOL;
export const DSH_RHINO_VISUAL_REVIEW_TOOL = 'rhino_assess_reference_view';
export const dshRhinoVisualReviewTool = {
  type: 'function' as const,
  function: { ...rhinoReferenceFidelityAssessmentTool.function, name: DSH_RHINO_VISUAL_REVIEW_TOOL,
    description: 'Optional. Record a comparison of the supplied references and the last viewport. Call alone immediately after viewing the images. This does not authorize or restrict subsequent edits.'},
};
const guardKind = 'dsh_rhino_guard';
const positive = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const currentCalls = (turn: DshRhinoTurn) => turn.calls.filter(call => call.messageId === turn.messageId);
const guardReceipt = (call: ChatToolCall) => call.status === 'error' && receipt(call).kind === guardKind && receipt(call).dispatched === false;

function readOnly(turn: DshRhinoTurn, name: string) {
  if (name === internalReview || name === DSH_RHINO_VISUAL_REVIEW_TOOL || isRhinoReadTool(name)) return true;
  const tool = getRhinoNativeTool(name, turn.conversationId);
  return tool?.readOnly === true && !tool.destructive && name !== headless
    && !['build','connect','solve','write','lifecycle'].includes(getRhinoNativeWorkflowPhase(name));
}

function freshView(call: ChatToolCall, documentId: unknown) {
  const r = receipt(call);
  return isRhinoViewportObservationTool(call.toolName) && call.status === 'completed' && r.source === 'rhino'
    && Number.isSafeInteger(r.documentId) && Number(r.documentId) >= 0 && (documentId === undefined || r.documentId === documentId)
    && !r.error && !r.isError && !r.cancelled && !r.reusedCompletedReceipt && positive(r.viewportImageCount);
}

function ordinaryCaptureError(call: ChatToolCall) {
  const r = receipt(call);
  return call.status === 'error' && typeof r.error === 'string' && !!r.error.trim()
    && !guardReceipt(call) && !isRhinoUnconfirmedWriteFailure(call) && !r.outcomeUnknown && !r.officialTargetMismatch
    && !r.cancelled && !r.reusedCompletedReceipt && !r.inspectionFailed && r.kind !== RHINO_INSPECTION_FAILURE;
}

// Only proof of a saved copy is used to defer the 3DM file check until export.
export function savedOfficialDraftCount(calls: ChatToolCall[], conversationId: string, documentId: number) {
  let target: unknown;
  let expected: number | undefined;
  for (const call of calls.slice().reverse()) {
    if (!call.toolName.startsWith('rhino_native_')) continue;
    const r = receipt(call);
    if (r.cancelled || r.reusedCompletedReceipt || r.outcomeUnknown || r.inspectionFailed || r.writeBlocked
      || r.officialTargetMismatch || r.resultOmitted || isRhinoUnconfirmedWriteFailure(call)) return;
    if (r.dispatched === false && call.status === 'error') continue;
    const tool = getRhinoNativeTool(call.toolName, conversationId);
    if (tool?.transport !== 'official-mcp' || tool.targetMode !== 'draft') return;
    if (call.toolName === officialViewport && ordinaryCaptureError(call) && !r.officialTarget) continue;
    if (unchangedDraftFailure(call)) {
      // The failed script's own checkpoint and both snapshots were verified.
      // It cannot supply a model on its own. Require the earlier successful
      // build to match the exact same process, document and inventory size.
      const proof = record(r.geometryVerification);
      target ??= proof.unchangedDraftTarget;
      if (proof.documentId !== documentId || !sameOfficialRhinoTarget(target, proof.unchangedDraftTarget)
        || typeof proof.afterObjectCount !== 'number' || !positive(proof.afterObjectCount)
        || expected !== undefined && expected !== proof.afterObjectCount) return;
      expected = proof.afterObjectCount;
      continue;
    }
    target ??= r.officialTarget;
    if (r.documentId !== documentId || r.officialMcp !== true || r.source !== 'rhino'
      || record(target).owned !== true || !sameOfficialRhinoTarget(target, r.officialTarget)) return;
    if (tool.readOnly || verifiedGeometryQuery(call)) continue;
    const checkpoint = record(r.checkpoint), proof = record(r.geometryVerification);
    const count = proof.afterObjectCount;
    if (!script(call.toolName) || !hasOfficialRhinoBuild([call]) || r.error || r.isError || (expected !== undefined && count !== expected)
      || typeof count !== 'number' || !positive(count) || proof.invalidCount !== 0 || proof.inwardCount !== 0
      || typeof r.operationId !== 'string' || !r.operationId || checkpoint.operationId !== r.operationId + ':checkpoint'
      || checkpoint.mode !== 'draft' || checkpoint.error || checkpoint.checkpointFailed || checkpoint.cancelled
      || checkpoint.reusedCompletedReceipt || checkpoint.resultOmitted || !sameOfficialRhinoTarget(target, checkpoint.target)
      || record(checkpoint.readback).objectCount !== count) return;
    return count;
  }
}

export function verifiedGeometryQuery(call: ChatToolCall) {
  if (call.status !== 'completed' || !script(call.toolName) || hasExplicitRhinoGeometryMutation(call.toolName, argsOf(call))) return false;
  const r = receipt(call), proof = record(r.geometryVerification);
  return r.source === 'rhino' && positive(r.documentId) && proof.documentId === r.documentId
    && !r.error && !r.isError && !r.cancelled && !r.reusedCompletedReceipt && !proof.writeFailed
    && proof.version === 1 && proof.structuralOnly === true && proof.status === 'no_geometry_change' && proof.documentChanged === false;
}

function confirmedScriptFailure(call: ChatToolCall) {
  const r = receipt(call), proof = record(r.geometryVerification);
  if (proof.emptyGeometryVerified || record(receipt(call).partialWriteEvidence).emptyGeometryVerified) return false;
  if (!script(call.toolName) || isRhinoUnconfirmedWriteFailure(call)
    || proof.version !== 1 || proof.structuralOnly !== true || !positive(proof.documentId)
    || proof.status !== 'no_geometry_change' || proof.documentChanged !== false) return false;
  if (call.status === 'error') return proof.writeFailed === true && proof.documentWriteWasDispatched === true;
  return call.status === 'completed' && proof.attemptedMutationUnchanged === true && !proof.writeFailed
    && r.source === 'rhino' && r.officialMcp === true && r.documentId === proof.documentId
    && !r.error && !r.isError && !r.resultOmitted && sameOfficialRhinoTarget(r.officialTarget, proof.unchangedDraftTarget)
    && hasExplicitRhinoGeometryMutation(call.toolName, argsOf(call));
}

function confirmedScriptTarget(call: ChatToolCall) {
  const r = receipt(call), proof = record(r.geometryVerification);
  const live = proof.unchangedLiveTarget !== undefined;
  const target = record(live ? proof.unchangedLiveTarget : proof.unchangedDraftTarget);
  if (!officialDraftScript(call.toolName) || !confirmedScriptFailure(call)
    || r.outcomeUnknown || r.cancelled || r.reusedCompletedReceipt || r.partialWriteEvidence || r.resultOmitted
    || r.officialTargetMismatch || r.writeBlocked || r.inspectionFailed || r.dispatched === false
    || (live && (proof.unchangedDraftTarget || call.status !== 'error'))
    || target.owned !== !live || target.documentId !== proof.documentId || !sameOfficialRhinoTarget(target, target)
    || !(positive(proof.beforeObjectCount) || (live || proof.verifiedEmptyDraft === true) && proof.beforeObjectCount === 0)
    || proof.beforeObjectCount !== proof.afterObjectCount || proof.afterObjectCount !== proof.unchangedCount
    || proof.addedCount || proof.changedCount || proof.deletedCount) return;
  return target;
}

function unchangedDraftFailure(call: ChatToolCall) {
  return confirmedScriptTarget(call)?.owned === true;
}

/** Inputs describe the native provider request actually sent, never fields parsed from model arguments. */
export interface DshRhinoVisualDelivery {
  conversationId: string;
  messageId: string;
  providerRound: number;
  viewportRound: number;
  viewportCallId: string;
  referenceImagesDelivered: boolean;
  viewportImagesDelivered: number;
  /** A new DSH request explicitly includes these previously validated pixels with the original references. */
  attachedToFirstRequest?: true;
}

export function acceptDshRhinoVisualReview(turn: DshRhinoTurn, call: ChatToolCall, context: {
  round: number; roundCallIds: readonly string[]; delivery?: DshRhinoVisualDelivery | null;
}) {
  const reject = (reason: string, reviewedWriteId?: string) => ({accepted:false, reason, receipt:{
    kind:guardKind,dispatched:false,error:reason,...(reviewedWriteId && {reviewAvailabilityRecheck: reviewedWriteId}),
  }} as const);
  const { delivery, round, roundCallIds } = context;
  if (!turn.hasReferenceImage || !delivery || delivery.conversationId !== turn.conversationId || delivery.messageId !== turn.messageId
    || delivery.referenceImagesDelivered !== true || !positive(delivery.viewportImagesDelivered)
    || !positive(round) || !positive(delivery.viewportRound) || delivery.providerRound !== round
    || (delivery.attachedToFirstRequest ? round !== 1 : delivery.viewportRound + 1 !== round)) {
    return reject('本次推理未收到匹配的原参考图与上一轮视口图像。');
  }
  const calls = currentCalls(turn);
  const slot = calls[calls.length-1];
  if (call.messageId !== turn.messageId || call.toolName !== DSH_RHINO_VISUAL_REVIEW_TOOL || call.status !== 'pending'
    || slot?.id !== call.id || slot.status !== 'pending' || slot.toolName !== call.toolName || slot.argumentsJson !== call.argumentsJson
    || roundCallIds.length !== 1 || roundCallIds[0] !== call.id || new Set(calls.map(c => c.id)).size !== calls.length) {
    return reject('视觉评审必须是本轮唯一的待处理工具。');
  }
  const prior = calls.slice(0,-1);
  const view = prior.find(item => item.id === delivery.viewportCallId);
  if (!view || !freshView(view, turn.officialDocumentId) || receipt(view).viewportImageCount !== delivery.viewportImagesDelivered
    || prior.slice(prior.indexOf(view) + 1).some(item => isRhino(item.toolName) && !readOnly(turn, item.toolName))) {
    return reject('视口图像与当前文档不匹配。');
  }
  const revisionId = prior.slice(0, prior.indexOf(view)).reverse().find(item =>
    isRhino(item.toolName) && !readOnly(turn, item.toolName) && item.status === 'completed')?.id ?? turn.resumedRevisionId ?? view.id;
  const args = argsOf(call);
  if (Object.keys(args).some(k => !['status','issues','correctionPlan','blockedReason'].includes(k))) return reject('评审参数含有未声明的字段。');
  try {
    const assessment = bindSubmittedRhinoVisualReview(args, revisionId, false);
    const referenceReview = {writeId:revisionId,viewportCallId:view.id,assessmentCallId:call.id};
    return { accepted: true, referenceReview, call: { ...call, toolName: internalReview, status: 'completed' as const,
      resultJson: JSON.stringify(assessment), completedAt: Date.now() } } as const;
  } catch (error) {
    return reject('评审参数无效。' + String(error));
  }
}

// The catalog has already been scoped by the host. A modeling request never narrows it.
export function buildDshRhinoProductGuidance<T extends {function:{name:string}}>(
  turn: Pick<DshRhinoTurn,'userText'|'hasReferenceImage'|'resumedRevisionId'> & { conversationId?: string }, offeredTools: readonly T[],
) {
  const python = turn.conversationId && getRhinoNativeTool(draftScript, turn.conversationId);
  const tools = offeredTools.map(tool => python && supportsRhinoInputs(python) ? withRhinoInputs(tool, python) : tool);
  const official = turn.conversationId && tools.map(tool => getRhinoNativeTool(tool.function.name, turn.conversationId!))
    .find(tool => tool?.transport === 'official-mcp');
  const names = tools.map(t => t.function.name);
  const instructions = official ? buildOfficialRhinoAgentInstruction(official.targetMode || 'draft')
    : names.includes(headless) ? 'The host manages the isolated Rhino draft and exports the saved 3DM.'
    : names.some(name => name.startsWith('rhino_native_')) ? buildRhinoPanelAgentInstruction(names) : '';
  return { tools, instructions };
}

const allowed = { allow: true, reason: '' } as const;
const deny = (reason: string) => ({ allow: false, reason, receipt: { kind: guardKind, dispatched: false, error: reason } } as const);

/** Veto only. On denial, persist the returned receipt as an error without invoking the executor. */
export function guardDshRhinoTool(turn: DshRhinoTurn, call: ChatToolCall) {
  const all = currentCalls(turn);
  const index = all.findIndex(c => c.id === call.id);
  if (index < 0 || call.messageId !== turn.messageId || all.filter(c => c.id === call.id).length !== 1
    || call.status !== 'pending' || all[index].status !== 'pending' || all[index].toolName !== call.toolName
    || all[index].argumentsJson !== call.argumentsJson) return deny('工具请求与本回合待执行记录不匹配。');
  const name = call.toolName;
  if (name === internalReview || name === DSH_RHINO_VISUAL_REVIEW_TOOL) return deny('参考图验收只接受宿主绑定图像的只读评审。');
  if (isRhino(name) && !isRhinoReadTool(name) && !getRhinoNativeTool(name, turn.conversationId)) return deny('当前会话未绑定这项 Rhino 工具。');
  if (!isRhino(name) || readOnly(turn, name)) return allowed;
  // A duplicate request cannot resolve whether an earlier write ran. A different operation
  // (including a changed script) has its own call ID and is independently authorized.
  const previous = all.slice(0, index).reverse().find(c => isRhino(c.toolName) && !readOnly(turn, c.toolName)
    && !guardReceipt(c) && receipt(c).dispatched !== false);
  if (previous && isUnchangedRhinoFailureReplay(previous, name, argsOf(call))) {
    return deny('相同写入已提交，保留原操作回执。');
  }
  return allowed;
}

export function isRhinoClarification(turn: DshRhinoTurn, answer: string) {
  if (turn.resumedRevisionId || !/[?？]|请(?:先)?(?:确认|选择|补充|提供)|\bplease (?:clarify|confirm|specify)\b/i.test(answer)) return false;
  if (/已(?:经)?.{0,8}(?:建好|做好|生成|完成|建模|创建|保存|导出|交付)|\b(?:built|completed|exported|saved|ready)\b/i.test(answer)) return false;
  return currentCalls(turn).every(c => c.status === 'completed' && !guardReceipt(c)
    && (readOnly(turn, c.toolName) || verifiedGeometryQuery(c)
      || ['search_tools', 'web_search', 'read_chat_attachment'].includes(c.toolName)));
}
