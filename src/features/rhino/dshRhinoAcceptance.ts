import type { ChatToolCall } from '../chat/model/chatTypes';
import {
  RHINO_ARGUMENT_REJECTION, RHINO_HEADLESS_GEOMETRY_REJECTION, RHINO_RUNTIME_COMPATIBILITY_REJECTION,
  RHINO_SCRIPT_PREFLIGHT_REJECTION, isLocalRhinoScriptRejection,
} from './rhinoArgumentRecovery';
import { rhinoExecutableScriptCode } from './rhinoScriptPreflight';
import { OFFICIAL_SCRIPT_GUIDANCE, supportsRhinoInputs, withRhinoInputs } from './rhinoOfficialInputs';
import { buildRhinoNativeFailureDiagnosisInstruction, isFreshRhinoFailureInspection, isRhinoFailureInspectionTool, rhinoBooleanDifferenceFailureLine,
  isRhinoUnconfirmedWriteFailure, isUnchangedRhinoFailureReplay } from './rhinoFailureRecovery';
import { checkpointExplanation } from './rhinoWriteFollowUp';
import { readableRhinoMcpFailure, rhinoDiagnosticText } from './rhinoErrorDiagnostic';
import { RHINO_INSPECTION_FAILURE } from './rhinoInspectionFailure';
import { hasExplicitRhinoGeometryMutation } from './rhinoDocumentGeometry';
import { assertGeometryCorrection, geometryFailureSummary } from './rhinoGeometryRecovery';
import { GH2_REPAIR_OUTPUTS_TOOL, GH2_VERIFY_MODEL_TOOL, gh2CompletionState, gh2IssueSummary } from './rhinoGh2Model';
import { buildGhSolveRecoveryInstruction, isStructuredGhSolveFailure, summarizeGhSolveFailure } from './rhinoGhSolveRecovery';
import { collectGhPythonComponentIds, isRhinoViewportObservationTool, VERIFY_GH_TOOL } from './rhinoGhSafety';
import { rhinoPostprocessFailure } from './rhinoPostprocessFailure';
import { getRhinoNativeTool, getRhinoNativeTools, isRhinoReadTool, RHINO_PLUGIN_SUBD_BUILD_TOOL } from './rhinoProtocol';
import { requestsRhinoAsIsDelivery, hasRhinoVisualDeliverable, headlessDeliveryIntent, isExplicitGhComponentsRequest, isRhinoClosedSolidRequest, isRhinoDocumentWriteRequest, keepsRhinoGeometryUnchanged, requestsRhinoModelingReference, requestsRhinoReferenceInspection, requiresRhinoContinuationWrite, rhinoUserRequest } from './rhinoRequestIntent';
import { GEOMETRY_PREFLIGHT_REJECTION, SAFE_PROFILE_TOOL } from './rhinoSafeModeling';
import { RHINO_MODELING_SKILL_RESOURCE_TOOL, RHINO_PART_ASSEMBLY_REVIEW_INSTRUCTION } from './rhinoProductModelingKnowledge';
import { buildRhinoRefinementInstruction, rhinoQualityIncompleteMessage, bindSubmittedRhinoVisualReview, getRhinoVisualFidelityAssessmentState, isRhinoVisualRefinementTool, rhinoReferenceFidelityAssessmentTool, RHINO_REFERENCE_FIDELITY_ASSESSMENT_TOOL, RHINO_REFERENCE_REVIEW_SCOPE, RHINO_REFINEMENT_LIMIT_REASON, RHINO_REVIEW_VERDICT_GUIDANCE } from './rhinoVisualFidelity';
import { buildRhinoWorkflowInstruction } from './rhinoRuntime';
import { buildWebSearchTurnInstruction } from '../chat/runtime/chatTurnPolicy';
import { failedIntermediateStep } from '../chat/runtime/chatToolRecovery';
import { getRhinoNativeWorkflowPhase } from './rhinoWorkflow';
import { buildOfficialRhinoAgentInstruction, buildRhinoPanelAgentInstruction } from './rhinoOfficialAgent';
import { activeRhinoScriptTarget, emptyDraftCorrectionIssue, isUnmodifiedEmptyCheckpoint, officialPartialWrite, sameOfficialRhinoTarget } from './rhinoOfficialClient';
import { hasOfficialRhinoBuild } from './rhinoPendingDelivery';
import { capturedRhinoView, describeRhinoViews, missingRhinoViews, requestedRhinoViews } from './rhinoRequestedViews';
import { inspectRhinoRepairScript, RHINO_REPAIR_INSTRUCTION } from '../../../src-tauri/harness-host/features/rhino-native-repair-plan.mjs';

/** The caller owns the bound conversation and supplies this assistant message's local calls in dispatch order. */
export interface DshRhinoTurn {
  conversationId: string;
  messageId: string;
  calls: readonly ChatToolCall[];
  userText: string;
  hasReferenceImage: boolean;
  canRefine?: boolean;
  /** Taken from this turn's host permission, never inferred from a model request. */
  fullAccess?: boolean;
  /** Host-only revision of the inventory just reopened in the bound workspace. */
  resumedRevisionId?: string;
  /** Validated at official MCP admission, independent of viewport and model output. */
  officialDocumentId?: number;
  /** Host proof that the scoped reviewer saw this viewport's pixels together with the original references. */
  referenceReview?: { writeId: string; viewportCallId: string; assessmentCallId: string };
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
const inspectHeadless = 'rhino_native_headless_inspect';
const script = (name: string) => /^rhino_native_run_(?:python|csharp|command)$/.test(name);
const officialViewport = 'rhino_native_get_viewport_image';
const internalReview = RHINO_REFERENCE_FIDELITY_ASSESSMENT_TOOL;
export const DSH_RHINO_VISUAL_REVIEW_TOOL = 'rhino_assess_reference_view';
export const dshRhinoVisualReviewTool = {
  type: 'function' as const,
  function: {...rhinoReferenceFidelityAssessmentTool.function, name: DSH_RHINO_VISUAL_REVIEW_TOOL,
    description: 'In a separate read-only call immediately after a fresh viewport, compare the observed image to all original references. ' + RHINO_REVIEW_VERDICT_GUIDANCE},
};
const guardKind = 'dsh_rhino_guard';
const reviewToolAvailability = /(?:\b(?:no|without|missing|only)\b.{0,90}\b(?:writes?|write tools?|editing|modeling|geometry tools?|read-only)\b|只(?:读|有.{0,10}读)|缺少.{0,16}(?:写入|修改|建模|编辑)(?:工具|接口)|没有.{0,16}(?:写入|修改|建模|编辑)(?:工具|接口))/i;
const guid = (v: unknown): v is string => typeof v === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(v);
const positive = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const sameIds = (a: unknown, b: unknown) => Array.isArray(a) && Array.isArray(b) && a.length > 0
  && a.length === b.length && new Set(a).size === a.length && a.every(id => guid(id) && b.includes(id));
const currentCalls = (turn: DshRhinoTurn) => turn.calls.filter(call => call.messageId === turn.messageId);
const guardReceipt = (call: ChatToolCall) => call.status === 'error' && receipt(call).kind === guardKind && receipt(call).dispatched === false;

export function isSupersededRhinoReviewRejection(turn: DshRhinoTurn, call: ChatToolCall) {
  const accepted = turn.referenceReview;
  if (!accepted || !guardReceipt(call)) return false;
  const calls = currentCalls(turn);
  const rejectedAt = calls.findIndex(item => item.id === call.id);
  if (rejectedAt < 0) return false;
  if (officialDraftScript(call.toolName) && turn.resumedRevisionId && reviewExistingOnly(turn)) {
    // A script is never dispatched for this check. Only retire a missing-review
    // denial after new, bound pixels and their verdict supersede it. Older
    // clients stored only the three standard guard fields.
    const r = receipt(call);
    const waiting = r.waitingForVisualReview === turn.resumedRevisionId && r.error === readOnlyReview
      && Object.keys(r).every(key => ['kind', 'dispatched', 'error', 'waitingForVisualReview', 'nextTools'].includes(key))
      || r.error === needsReview && Object.keys(r).every(key => ['kind', 'dispatched', 'error'].includes(key));
    return waiting && calls.findIndex(c => c.id === accepted.viewportCallId) > rejectedAt
      && !!reviewedOriginal(turn, calls);
  }
  // A script rejected before dispatch cannot invalidate the bound image and
  // verdict for this exact draft. Older review guards only stored the error.
  const denial = receipt(call);
  if (officialDraftScript(call.toolName) && (denial.error === needsReview || denial.error === reviewedScriptSkipped)) {
    const write = reviewRevision(turn, calls)?.write;
    const documentId = turn.officialDocumentId;
    if (!write || write.id !== accepted.writeId || calls.indexOf(write) >= rejectedAt || !documentId
      || !officialReadViewport(turn, officialViewport)
      || !Object.keys(denial).every(key => ['kind', 'dispatched', 'error', 'reviewGuardRevision'].includes(key))
      || (denial.reviewGuardRevision !== write.id && (denial.error !== needsReview || 'reviewGuardRevision' in denial))) return false;
    const view = calls.find(c => c.id === accepted.viewportCallId);
    return view?.toolName === officialViewport && reviewAfter(turn, calls, write)?.status === 'complete'
      && !!savedOfficialDraftCount(calls.slice(calls.indexOf(write)), turn.conversationId, documentId);
  }
  const completedReviewId = receipt(call).completedReviewId;
  if (typeof completedReviewId === 'string' && calls.slice(0, rejectedAt).some(item =>
    item.id === completedReviewId && item.toolName === internalReview && item.status === 'completed')) return true;
  const expected = receipt(call).expectedFollowThroughStep;
  if (expected && calls.slice(rejectedAt + 1).some(item => {
    if (item.toolName === internalReview && expected === DSH_RHINO_VISUAL_REVIEW_TOOL) return item.id === accepted.assessmentCallId;
    if (item.toolName === headless && expected === headless) return structuralProof(turn, item);
    return item.toolName === expected && item.id === accepted.viewportCallId && isRhinoViewportObservationTool(item.toolName);
  })) return true;
  if (call.toolName === headless && receipt(call).waitingForVisualReview) {
    const later = calls.slice(rejectedAt + 1);
    const reviewed = later.find(item => item.id === accepted.writeId && item.toolName === headless && structuralProof(turn, item));
    // A different construction can resolve the original issue. Only a new verified
    // revision with a host-bound complete assessment supersedes this unexecuted edit.
    if (reviewed && reviewAfter(turn, calls, reviewed)?.status === 'complete') return true;
    return later.some(item => item.toolName === headless && structuralProof(turn, item)
      && isUnchangedRhinoFailureReplay(call, item.toolName, argsOf(item)));
  }
  if (call.toolName !== DSH_RHINO_VISUAL_REVIEW_TOOL) return false;
  if (!turn.resumedRevisionId) {
    const write = calls.find(c => c.id === accepted.writeId);
    const view = calls.slice(rejectedAt + 1).find(c => c.id === accepted.viewportCallId);
    if (!write || !view || !structuralProof(turn, write)) return false;
    const assessment = reviewAfter(turn, calls, write);
    if (!assessment) return false;
    if (write.toolName !== headless && !(receipt(call).missingReviewRevision === true && calls.indexOf(write) > rejectedAt)) {
      // A review refusal belongs to the revision it inspected. A complete
      // re-review may cover that revision or a later repair of the same model.
      // Require real writes on both sides and the same process/document.
      const inspected = reviewRevision(turn, calls.slice(0, rejectedAt))?.write;
      if (!inspected || !script(inspected.toolName) || !structuralProof(turn, inspected)
        || assessment.status !== 'complete' || reviewRevision(turn, calls)?.write !== write
        || !script(write.toolName) || !officialReadViewport(turn, view.toolName)
        || Object.keys(receipt(call)).some(k => !['kind', 'dispatched', 'error'].includes(k))) return false;
      const original = receipt(inspected), saved = receipt(write), image = receipt(view);
      if ([original, saved, image].some(r => r.source !== 'rhino' || r.officialMcp !== true || r.documentId !== turn.officialDocumentId
        || r.cancelled || r.outcomeUnknown || r.inspectionFailed || r.officialTargetMismatch || r.resultOmitted || r.writeBlocked)
        || !sameOfficialRhinoTarget(original.officialTarget, saved.officialTarget)
        || record(saved.officialTarget).documentId !== turn.officialDocumentId
        || !sameOfficialRhinoTarget(saved.officialTarget, image.officialTarget)) return false;
    }
  }
  return rejectedAt >= 0 && calls.slice(rejectedAt + 1).some(item => item.id === accepted.assessmentCallId
    && item.toolName === internalReview && item.status === 'completed' && receipt(item).reviewedWriteId === accepted.writeId);
}

function readOnly(turn: DshRhinoTurn, name: string) {
  if (isRhinoReadTool(name)) return true;
  const tool = getRhinoNativeTool(name, turn.conversationId);
  return tool?.readOnly === true && !tool.destructive && name !== headless
    && !['build','connect','solve','write','lifecycle'].includes(getRhinoNativeWorkflowPhase(name));
}

function correctionTool(call: ChatToolCall) {
  const r = receipt(call);
  if (call.status !== 'error' || isRhinoUnconfirmedWriteFailure(call) || r.documentChanged === true || r.scriptExecuted === true
    || record(r.geometryVerification).writeFailed === true) return;
  if (r.kind === RHINO_RUNTIME_COMPATIBILITY_REJECTION && call.toolName === 'rhino_native_run_csharp'
    && r.dispatched === true && r.scriptExecuted === false && r.documentChanged === false
    && record(r.geometryVerification).status === 'no_geometry_change') return 'rhino_native_run_python';
  if (r.kind === GEOMETRY_PREFLIGHT_REJECTION && call.toolName === SAFE_PROFILE_TOOL
    && r.stage === 'preflight' && r.documentChanged === false) return call.toolName;
  if (r.kind === RHINO_HEADLESS_GEOMETRY_REJECTION && call.toolName === headless && r.documentChanged === false) return call.toolName;
  // A malformed or contradictory receipt cannot establish non-dispatch.
  if (officialDraftScript(call.toolName) && (r.kind === RHINO_SCRIPT_PREFLIGHT_REJECTION || r.kind === RHINO_ARGUMENT_REJECTION)
    && r.correctionTool === call.toolName && !isLocalRhinoScriptRejection(call, r)) return;
  if ((r.kind === RHINO_ARGUMENT_REJECTION || r.kind === RHINO_SCRIPT_PREFLIGHT_REJECTION)
    && r.toolName === call.toolName && r.dispatched === false) return typeof r.correctionTool === 'string' ? r.correctionTool : call.toolName;
}

function differenceWithoutResult(call: ChatToolCall) {
  const r = receipt(call);
  return r.kind === RHINO_HEADLESS_GEOMETRY_REJECTION && r.documentChanged === false && argsOf(call).operation === 'difference'
    && /operation produced no usable solids|差集未返回实体/.test(String(r.error));
}

function conflictingPreservation(call: ChatToolCall) {
  const r = receipt(call);
  return correctionTool(call) === headless && (r.reason === 'conflicting_preserve_ids'
    || r.error === 'preserveIds must be distinct and disjoint from all consumed IDs.');
}

function preparesSeparateCutter(call: ChatToolCall, later: ChatToolCall[], candidate?: ChatToolCall) {
  if (!candidate || !conflictingPreservation(call)) return false;
  const inspected = later.findIndex(item => item.toolName === inspectHeadless && item.status === 'completed'
    && !receipt(item).error && !receipt(item).reusedCompletedReceipt && Array.isArray(receipt(item).objects));
  const args = argsOf(candidate);
  return inspected >= 0 && later.slice(inspected + 1).filter(item => item.toolName === headless && item.status === 'completed' && receipt(item).committed === true && !receipt(item).reusedCompletedReceipt).length < 4
    && candidate.toolName === headless && ['box','cylinder','sphere','extrude','loft','revolve'].includes(String(args.operation))
    && (!Array.isArray(args.ids) || args.ids.length === 0);
}

function missingHeadlessObject(call: ChatToolCall) {
  if (correctionTool(call) !== headless) return false;
  const match = /^Object ([\da-f-]+) does not exist\. Inspect current geometry\.$/i.exec(String(receipt(call).error));
  return !!match && guid(match[1]);
}

function changesDifferenceGeometry(old: Data, args: Data) {
  const ids = (value: unknown) => Array.isArray(value) ? value.map(id => String(id).toLowerCase()) : [];
  const [body, ...cutters] = ids(old.ids);
  const [nextBody, ...nextCutters] = ids(args.ids);
  const extension = record(old.cutterExtension), nextExtension = record(args.cutterExtension);
  const changed = body !== nextBody || !sameIds(cutters,nextCutters)
    || extension.distance !== nextExtension.distance || extension.direction !== nextExtension.direction;
  const preserves = (key: string) => !Array.isArray(old[key]) || old[key].every(item =>
    Array.isArray(args[key]) && args[key].some(value => JSON.stringify(item) === JSON.stringify(value)));
  return changed && preserves('preserveIds') && preserves('removedMaterialPoints');
}

function scriptCode(call: ChatToolCall) {
  const args = argsOf(call);
  if (call.toolName === 'rhino_native_run_python' && Object.keys(args).length === 1
    && (args.geometry || args.inspectMethods)) return JSON.stringify(args);
  const source = args.script;
  return typeof source === 'string' ? rhinoExecutableScriptCode(call.toolName, source).replace(/\s+/g, '') : '';
}

function matchesCorrection(failed: ChatToolCall, next: ChatToolCall) {
  if (correctionTool(failed) !== next.toolName || isUnchangedRhinoFailureReplay(failed, next.toolName, argsOf(next))) return false;
  const r = receipt(failed);
  if (isLocalRhinoScriptRejection(failed, r)) {
    const before = scriptCode(failed), after = scriptCode(next);
    // Schema validation can fail before there is even a script (missing or mixed inputs).
    return (!!before || r.kind === RHINO_ARGUMENT_REJECTION) && !!after && before !== after;
  }
  if (r.kind === RHINO_HEADLESS_GEOMETRY_REJECTION) {
    const old = argsOf(failed), args = argsOf(next);
    if (r.reason === 'ineffective_transform' && r.dispatched === false) return true;
    if (r.reason === 'removal_not_authorized') return typeof args.operation === 'string' && args.operation !== 'remove';
    return old.operation === args.operation && old.name === args.name
      && (!differenceWithoutResult(failed) || changesDifferenceGeometry(old, args));
  }
  return true;
}

const uncertain = (call: ChatToolCall) => {
  const reason = checkpointExplanation(rhinoDiagnosticText(call.resultJson));
  if (reason) return reason + ' 模型可能已写入，已保留原文档并暂停重复写入。';
  return `无法确认 ${call.toolName} 的写入结果，已保留现有文档。请只读检查当前状态，本回合不再自动写入。`;
};
function targetMismatch(call: ChatToolCall) {
  if (call.status !== 'error' || !isRhino(call.toolName)) return;
  const r = receipt(call);
  if (r.reusedCompletedReceipt || !isRhinoUnconfirmedWriteFailure(call)) return;
  if (r.officialTargetMismatch === 'document') return 'Rhino 回执对应另一份文档。请切回本次建模的原文档，只读检查现有对象。';
  if (r.officialTargetMismatch === 'binding') return '无法核实原 Rhino 实例和文档的身份。请在原窗口只读检查原文档。';
}

// Reporting a difference never counts as a completed write, a repair permit or a saved file.
function failedWriteSummary(turn: DshRhinoTurn, call: ChatToolCall, later: ChatToolCall[]) {
  const mismatch = targetMismatch(call) || later.map(targetMismatch).find(Boolean);
  if (mismatch) return mismatch + '无法确认写入结果，本回合不再自动写入。';
  const r = receipt(call);
  if (call.toolName !== 'rhino_native_run_python' || call.status !== 'error' || !r.partialWriteEvidence
    || r.reusedCompletedReceipt || r.outcomeUnknown || r.cancelled || isRhinoUnconfirmedWriteFailure(call)) return uncertain(call);
  const partial = officialPartialWrite(turn.conversationId, turn.messageId, call.id, r.partialWriteEvidence);
  if (!partial || partial.evidence.documentId !== turn.officialDocumentId) return uncertain(call);
  const { documentId, beforeObjectCount, afterObjectCount, addedCount, changedCount, deletedCount } = partial.evidence;
  const changes = [addedCount && `新增 ${addedCount} 个`, changedCount && `修改 ${changedCount} 个`, deletedCount && `删除 ${deletedCount} 个`].filter(Boolean);
  const reason = partial.diagnostic ? readableRhinoMcpFailure(partial.diagnostic) : '';
  const summary = partial.evidence.emptyGeometryVerified
    ? (partial.evidence.missingName ? `Rhino 脚本中的 ${partial.evidence.missingName} 未定义。`
      : `Rhino 脚本调用了不可用的 ${partial.evidence.missingType}.${partial.evidence.missingMember}。`)
      + `前后检查和 3DM 回读均为 0 个对象，文档已有 ${partial.evidence.emptyGeometryLayerCount} 个图层，图层设置可能已改变。`
    : `Rhino 建模脚本执行失败。${reason}\n原文档已有变化。执行前有 ${beforeObjectCount} 个对象，执行后有 ${afterObjectCount} 个（${changes.join('、')}）。`;
  const switched = later.some(c => inspectionIssue(c) && receipt(c).code === 'RHINO_MCP_DOCUMENT_CHANGED');
  if (switched) return summary + '后续检查发现 Rhino 实例或文档已切换。请切回原文档核对，不能自动重放脚本。';
  const followUp = later.filter(c => isRhino(c.toolName) && !guardReceipt(c));
  const context = [...followUp].reverse().find(c => c.toolName === 'rhino_native_get_context');
  let layers = '';
  if (context && followUp.every(c => readOnly(turn, c.toolName)) && boundRead(turn, context, documentId)
    && officialInventory(context, afterObjectCount) === 'complete') {
    const read = receipt(context), envelope = parse(String(read.content)), payload = record(envelope.payload);
    const document = record(payload.document);
    if (partial.matchesTarget(read.officialTarget) && !read.outcomeUnknown && !read.resultOmitted && !read.cancelled
      && !envelope.isError && !payload.isError && !document.error && !document.isError && positive(document.layerCount))
      layers = `后续只读检查确认同一文档有 ${document.layerCount} 个图层。`;
  }
  return summary + layers + '模型尚未验收。为避免重复写入，本回合不会自动重放脚本。';
}
function inspectionIssue(call: ChatToolCall) {
  if (call.status !== 'error' || !isRhino(call.toolName)) return;
  const r = receipt(call);
  if (r.kind === RHINO_INSPECTION_FAILURE && !r.outcomeUnknown && !isRhinoUnconfirmedWriteFailure(call)
    && typeof r.error === 'string') return r.error;
}
const incomplete = (call: ChatToolCall) => `${call.toolName} 尚缺少有效的原生验收回执，无法确认完成。`;

// The native host skips the first checkpoint when its two independent
// snapshots prove an empty draft stayed untouched. This is never a save.
function unchangedEmptyDraftQuery(turn: DshRhinoTurn, call: ChatToolCall) {
  if (call.toolName !== draftScript || !(verifiedGeometryQuery(call) || verifiedEmptyDraftFailure(call))) return false;
  const r = receipt(call), cp = record(r.checkpoint), target = record(r.officialTarget), proof = record(r.geometryVerification);
  const tool = getRhinoNativeTool(call.toolName, turn.conversationId);
  return tool?.transport === 'official-mcp' && tool.targetMode === 'draft'
    && target.owned === true && target.documentId === turn.officialDocumentId && target.documentId === r.documentId
    && sameOfficialRhinoTarget(target, target) && typeof r.operationId === 'string' && !!r.operationId
    && isUnmodifiedEmptyCheckpoint(cp) && !r.files && !r.readback
    && proof.beforeObjectCount === 0 && proof.afterObjectCount === 0
    && proof.addedCount === 0 && proof.changedCount === 0 && proof.deletedCount === 0;
}

// A later preflight error cannot repair an earlier uncertain write or a
// checkpoint for a different session. Only check metadata the host actually sent.
function inconsistentScriptResult(turn: DshRhinoTurn, call: ChatToolCall) {
  if (!officialDraftScript(call.toolName) || call.status !== 'completed') return false;
  const r = receipt(call), checkpoint = record(r.checkpoint), proof = record(r.geometryVerification);
  if (r.officialMcp !== true) return false;
  return !!(r.reusedCompletedReceipt || r.outcomeUnknown || r.cancelled || r.resultOmitted || r.officialTargetMismatch
    || r.checkpointFailed || r.inspectionFailed || r.writeBlocked
    || positive(turn.officialDocumentId) && r.documentId !== turn.officialDocumentId
    || proof.status === 'no_geometry_change' && (proof.documentChanged || proof.addedCount || proof.changedCount
      || proof.deletedCount || proof.beforeObjectCount !== proof.afterObjectCount)
    || r.checkpoint !== undefined && (checkpoint.error || checkpoint.cancelled
      || checkpoint.checkpointFailed || checkpoint.outcomeUnknown || checkpoint.reusedCompletedReceipt || checkpoint.resultOmitted
      || (checkpoint.outcome === 'not_required' ? !unchangedEmptyDraftQuery(turn, call)
        : checkpoint.outcome !== 'completed' || !sameOfficialRhinoTarget(r.officialTarget, checkpoint.target)
          || !r.operationId || checkpoint.operationId !== r.operationId + ':checkpoint')));
}

function structuralProof(turn: DshRhinoTurn, call: ChatToolCall) {
  const r = receipt(call), g = record(r.geometryVerification), closed = isRhinoClosedSolidRequest(turn.userText);
  if (call.status !== 'completed' || r.reusedCompletedReceipt || r.error || r.isError || inconsistentScriptResult(turn, call)) return false;
  if (script(call.toolName)) return g.version === 1 && g.status === 'passed' && g.structuralOnly === true
    && g.documentChanged === true && g.writeFailed !== true && g.invalidCount === 0 && g.inwardCount === 0
    && (r.documentId === undefined || r.documentId === g.documentId)
    && (positive(g.addedCount) || positive(g.changedCount))
    && (!closed || g.requireClosedSolids === true && positive(g.closedSolidCount));
  if (call.toolName === SAFE_PROFILE_TOOL) {
    const args = argsOf(call);
    return r.version === 1 && r.status === 'committed' && r.stage === 'commit' && r.documentChanged === true && r.valid === true
      && r.solid === true && Array.isArray(r.objectIds) && positive(r.partCount) && r.partCount === r.objectIds.length
      && args.mode === 'commit' && Array.isArray(args.parts) && args.parts.length === r.partCount
      && r.objectIds.every(guid) && new Set(r.objectIds).size === r.partCount;
  }
  const args = argsOf(call);
  const validPart = (part: Data) => guid(part.id) && part.valid === true && (!(closed || args.requireClosed === true) || part.closed === true);
  if (call.toolName === headless) {
    if (r.committed !== true || typeof r.operation !== 'string' || r.operation !== args.operation || !Array.isArray(r.objects)) return false;
    const objects = r.objects.map(record);
    if (r.operation === 'remove' || r.operation === 'move' || r.operation === 'rotate') {
      return Array.isArray(args.ids) && args.ids.length > 0 && args.ids.every(id => guid(id) && (r.operation === 'remove'
        ? objects.every(part => guid(part.id) && part.id !== id)
        : objects.some(part => part.id === id && validPart(part))));
    }
    return objects.some(part => validPart(part) && (typeof args.name !== 'string' || part.name === args.name.trim())
      && (typeof args.subdId !== 'string' || part.id === args.subdId)
      && part.geometryType === (['subd','edit_subd'].includes(r.operation as string) ? 'SubD' : 'Brep'));
  }
  if (call.toolName === RHINO_PLUGIN_SUBD_BUILD_TOOL) {
    const part = record(r.object);
    return r.committed === true && r.operation === args.operation && ['subd','edit_subd'].includes(String(r.operation))
      && part.geometryType === 'SubD' && validPart(part) && (r.operation !== 'edit_subd' || part.id === args.subdId);
  }
  return false;
}

function stagedGraph(call: ChatToolCall) {
  return /^rhino_native_g[12]_/.test(call.toolName) && ['build','connect','solve'].includes(getRhinoNativeWorkflowPhase(call.toolName));
}

function isBoundZoom(call: ChatToolCall) {
  const args = argsOf(call);
  return call.toolName === 'rhino_native_zoom_to_layer' && Object.keys(args).length === 1 && typeof args.layer === 'string' && !!args.layer.trim()
    || call.toolName === 'rhino_native_zoom_to_object' && Object.keys(args).length === 1 && guid(args.objectId);
}

const contextualReview = (turn: DshRhinoTurn) => turn.hasReferenceImage || requestsRhinoModelingReference(turn.userText);
// Only a headless four-view sheet uses documentId 0. Official documents keep
// the same positive serial across a resumed turn and all subsequent revisions.
function reviewDocument(turn: DshRhinoTurn, write?: ChatToolCall) {
  if (!write) return turn.resumedRevisionId ? turn.officialDocumentId ?? 0 : undefined;
  const r = receipt(write);
  const id = r.documentId ?? record(r.geometryVerification).documentId;
  if (turn.officialDocumentId !== undefined && id !== turn.officialDocumentId) return null;
  return id;
}

function viewportTools(turn: DshRhinoTurn) {
  const tools = getRhinoNativeTools(turn.conversationId);
  return tools.some(t => t.transport === 'official-mcp')
    ? tools.filter(t => t.transport === 'official-mcp' && isRhinoViewportObservationTool(t.name)).map(t => t.name)
    : ['rhino_review_viewport'];
}

function assemblingOfficialDraft(turn: DshRhinoTurn, prior: ChatToolCall[], revision: ChatToolCall, next: string) {
  if (!turn.canRefine || !turn.hasReferenceImage || turn.resumedRevisionId || !positive(turn.officialDocumentId)
    || keepsRhinoGeometryUnchanged(turn.userText) || requestsOnlyRhinoReview(turn.userText)
    || prior.some(call => call.toolName === internalReview && call.status === 'completed')) return false;
  const tool = getRhinoNativeTool(next, turn.conversationId);
  const saved = receipt(revision);
  return tool?.transport === 'official-mcp' && tool.targetMode === 'draft' && script(next) && isRhinoVisualRefinementTool(tool)
    && saved.officialMcp === true && record(saved.officialTarget).owned === true
    && reviewDocument(turn, revision) === turn.officialDocumentId && structuralProof(turn, revision);
}

function freshView(call: ChatToolCall, documentId: unknown) {
  const r = receipt(call);
  return isRhinoViewportObservationTool(call.toolName) && call.status === 'completed' && r.source === 'rhino'
    && Number.isSafeInteger(r.documentId) && Number(r.documentId) >= 0 && (documentId === undefined || r.documentId === documentId)
    && !r.error && !r.isError && !r.cancelled && !r.reusedCompletedReceipt && positive(r.viewportImageCount);
}

function officialReadViewport(turn: DshRhinoTurn, name: string) {
  if (name !== officialViewport || !positive(turn.officialDocumentId)) return false;
  const tool = getRhinoNativeTool(name, turn.conversationId);
  return tool?.transport === 'official-mcp' && readOnly(turn, name);
}

// Count only fresh native views of this revision and this process. A matching
// document serial in a second open instance is not evidence of the same model.
function missingOfficialViews(turn: DshRhinoTurn, calls: ChatToolCall[], write?: ChatToolCall) {
  if (!officialReadViewport(turn, officialViewport) || (write && !script(write.toolName))) return [];
  const requested = requestedRhinoViews(turn.userText);
  if (!requested.length) return [];
  const after = write ? calls.slice(calls.indexOf(write) + 1) : calls;
  const views = after.filter(c => c.toolName === officialViewport && freshView(c, turn.officialDocumentId));
  const anchor = write ?? views[views.length - 1];
  const target = anchor && receipt(anchor).officialTarget;
  const captures = views.map(c => {
    const r = receipt(c);
    if (r.officialMcp !== true || r.resultOmitted || r.outcomeUnknown || r.officialTargetMismatch
      || record(target).documentId !== turn.officialDocumentId || !sameOfficialRhinoTarget(target, r.officialTarget)) return;
    return capturedRhinoView(argsOf(c).view, r.content);
  });
  return missingRhinoViews(requested, captures);
}

function requestMissingViews(turn: DshRhinoTurn, missing: ReturnType<typeof missingOfficialViews>) {
  return '当前版本还缺' + describeRhinoViews(missing) + '。请用 ' + officialViewport + ' 逐个只读补拍，保留已完成的模型。'
    + (turn.hasReferenceImage ? '看完所有指定视角后，对照参考图单独提交 ' + DSH_RHINO_VISUAL_REVIEW_TOOL + '。' : '');
}

function ordinaryCaptureError(call: ChatToolCall) {
  const r = receipt(call);
  return call.status === 'error' && typeof r.error === 'string' && !!r.error.trim()
    && !guardReceipt(call) && !isRhinoUnconfirmedWriteFailure(call) && !r.outcomeUnknown && !r.officialTargetMismatch
    && !r.cancelled && !r.reusedCompletedReceipt && !r.inspectionFailed && r.kind !== RHINO_INSPECTION_FAILURE;
}

// A failed transport fallback only describes that capture. A different
// model-requested view is a new read, subject to the same target checks.
function viewportCorrection(turn: DshRhinoTurn, calls: ChatToolCall[]) {
  const failures: ChatToolCall[] = [];
  for (const c of calls) {
    if (c.toolName !== officialViewport) continue;
    if (freshView(c, turn.officialDocumentId) && receipt(c).officialMcp === true) failures.length = 0;
    else if (c.status === 'error' && !guardReceipt(c)) failures.push(c);
  }
  if (failures.length) return { failures, retry: failures.every(ordinaryCaptureError) };
}

// A verified draft may be useful even when the subsequent visual check fails.
// Do not fall back past an unverified write, a changed target or an empty model.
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

function reviewRevision(turn: DshRhinoTurn, calls: ChatToolCall[]) {
  const write = [...calls].reverse().find(c => stagedName(turn,c.toolName) && !guardReceipt(c)
    && !isRhinoViewportObservationTool(c.toolName) && !correctionTool(c) && !verifiedGeometryQuery(c));
  if (write) {
    if (structuralProof(turn, write) || (stagedGraph(write) && write.toolName.startsWith('rhino_native_g2_') && gh2AuditPassed(calls, turn))) {
      return { id: write.id, write };
    }
    return;
  }
  if (turn.resumedRevisionId) return { id: turn.resumedRevisionId, write: undefined };
}

function missingReviewRevision(turn: DshRhinoTurn) {
  const canBuild = turn.canRefine && getRhinoNativeTool(headless, turn.conversationId)
    && isRhinoDocumentWriteRequest(turn.userText) && !keepsRhinoGeometryUnchanged(turn.userText);
  return canBuild
    ? { error: '当前没有已提交或已恢复的几何版本。请先按本轮需求执行后台建模，取得提交回执，再获取新四视图并对照原图验收。', nextTools: [headless] }
    : { error: '当前没有可绑定的原生几何版本。检查清单和视口仅提供观察结果。请核对本会话、画布和原工作件的绑定；恢复有效版本后重新获取视口再验收。', nextTools: [] };
}

function reviewAfter(turn: DshRhinoTurn, calls: ChatToolCall[], write?: ChatToolCall) {
  const binding = turn.referenceReview;
  const revisionId = write?.id ?? turn.resumedRevisionId;
  if (!turn.hasReferenceImage || !binding || binding.writeId !== revisionId) return undefined;
  const after = write ? calls.slice(calls.indexOf(write) + 1) : calls;
  const image = after.findIndex(c => c.id === binding.viewportCallId && freshView(c, reviewDocument(turn, write)));
  const reviews = image < 0 ? [] : after.slice(image + 1).filter(c => c.toolName === internalReview);
  const state = getRhinoVisualFidelityAssessmentState(reviews, revisionId);
  // Rewording a verdict for the same geometry cannot clear an unresolved defect.
  if (after.filter(c => c.toolName === internalReview).length !== 1 || state.hasReviewError
    || reviews.length !== 1 || reviews[0].id !== binding.assessmentCallId || reviews[0].status !== 'completed'
    || receipt(reviews[0]).reusedCompletedReceipt) return undefined;
  return state.current;
}
const needsReview = '当前几何版本尚未通过参考图外观验收，需要该版本的新视口图像及对应的只读评审。';
const reviewedScriptSkipped = '当前几何版本已通过参考图外观验收。此脚本未执行，验收结果保留。请使用只读工具核对其余信息。';
const readOnlyReview = '本轮只核验原稿，未执行脚本。请用只读工具核对对象和所需视角，再单独提交参考图评审。';

function reviewExistingOnly(turn: Pick<DshRhinoTurn, 'userText' | 'resumedRevisionId' | 'hasReferenceImage'>) {
  return !!turn.resumedRevisionId && turn.hasReferenceImage
    && (requestsRhinoAsIsDelivery(turn.userText) || requestsOnlyRhinoReview(turn.userText));
}

function reviewedOriginal(turn: DshRhinoTurn, calls: ChatToolCall[]) {
  const binding = turn.referenceReview;
  if (!binding || !turn.resumedRevisionId || binding.writeId !== turn.resumedRevisionId
    || !officialReadViewport(turn, officialViewport)
    || getRhinoNativeTool(officialViewport, turn.conversationId)?.targetMode !== 'draft') return;
  const image = calls.find(c => c.id === binding.viewportCallId && c.toolName === officialViewport);
  const reviewAt = calls.findIndex(c => c.id === binding.assessmentCallId && c.toolName === internalReview);
  if (!image || reviewAt <= calls.indexOf(image) || missingOfficialViews(turn, calls.slice(0, reviewAt)).length) return;
  const target = record(receipt(image).officialTarget);
  if (!target.owned || target.documentId !== turn.officialDocumentId) return;
  for (const call of calls) {
    if (!isRhino(call.toolName) || guardReceipt(call) || call.toolName === internalReview || isRhinoReadTool(call.toolName)) continue;
    const r = receipt(call);
    if (!readOnly(turn, call.toolName) || call.status !== 'completed' || r.source !== 'rhino' || r.officialMcp !== true
      || r.documentId !== turn.officialDocumentId || !sameOfficialRhinoTarget(target, r.officialTarget)
      || r.error || r.isError || r.outcomeUnknown || r.cancelled || r.officialTargetMismatch || r.resultOmitted
      || r.reusedCompletedReceipt || r.inspectionFailed || r.writeBlocked) return;
  }
  return reviewAfter(turn, calls);
}

/** Only a verified nonempty headless commit may start or summarize automatic follow-through. */
export function headlessReviewCheckpoint(turn: DshRhinoTurn) {
  if (!turn.hasReferenceImage) return;
  const calls = currentCalls(turn);
  if (calls.some(c => ['pending','running','awaiting-approval','declined','cancelled'].includes(c.status))
    || calls.some(c => c.status === 'error' && !isRhino(c.toolName) && c.toolName !== 'finish_task')
    || writeBlocker(turn, calls)) return;
  const revision = reviewRevision(turn, calls);
  const write = revision?.write;
  if (!revision || (write && write.toolName !== headless) || !getRhinoNativeTool(headless,turn.conversationId)) return;
  const inventory = write || [...calls].reverse().find(call => call.toolName === inspectHeadless && call.status === 'completed'
    && !receipt(call).error && !receipt(call).reusedCompletedReceipt);
  const objects = inventory && receipt(inventory).objects;
  if (!Array.isArray(objects) || !objects.length || !objects.every(p => guid(record(p).id))
    || new Set(objects.map(p => p.id.toLowerCase())).size !== objects.length) return;
  const after = write ? calls.slice(calls.indexOf(write) + 1) : calls;
  const assessment = reviewAfter(turn, calls, write);
  const view = [...after].reverse().find(c => isRhinoViewportObservationTool(c.toolName) && !guardReceipt(c)
    && (!assessment || c.id === turn.referenceReview?.viewportCallId));
  const exhausted = getRhinoVisualFidelityAssessmentState(calls).exhausted;
  return { write, revisionId: revision.id, objects, assessment, exhausted,
    viewport: view && freshView(view, 0) ? view : undefined,
    recapture: !!view && after.slice(after.indexOf(view) + 1).some(c => c.toolName === DSH_RHINO_VISUAL_REVIEW_TOOL && guardReceipt(c)) };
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
  const blocker = writeBlocker(turn, prior);
  if (blocker) {
    // Reviewing a failed attempt cannot clear the prior verdict. Point back to
    // the verified repair, then let a fresh bound review retire this refusal.
    const repair = turn.referenceReview && pendingRhinoModelRepair({ ...turn, calls: prior });
    if (repair?.automatic && repair.nextTools.some(officialDraftScript)) {
      return { accepted: false, reason: blocker, receipt: { kind: guardKind, dispatched: false, error: blocker,
        instruction: repair.instruction, nextTools: repair.nextTools, expectedFollowThroughStep: DSH_RHINO_VISUAL_REVIEW_TOOL } } as const;
    }
    return reject(blocker);
  }
  const proof = reviewRevision(turn, prior);
  if (!proof) {
    const { error, nextTools } = missingReviewRevision(turn);
    return { accepted: false, reason: error, receipt: { kind: guardKind, dispatched: false, missingReviewRevision: true, error, nextTools } } as const;
  }
  const { id: revisionId, write: revision } = proof;
  const after = revision ? prior.slice(prior.indexOf(revision)+1) : prior;
  const view = [...after].reverse().find(c => isRhinoViewportObservationTool(c.toolName) && !guardReceipt(c));
  if (!view || view.id !== delivery.viewportCallId || !freshView(view, reviewDocument(turn, revision))
    || receipt(view).viewportImageCount !== delivery.viewportImagesDelivered
    || after.some(c => c.toolName === internalReview)) return reject('视口图像与当前版本不匹配，或该版本已经评审。');
  const args = argsOf(call);
  const missing = missingOfficialViews(turn, prior, revision);
  if (missing.length && args.status === 'complete') {
    const reason = requestMissingViews(turn, missing);
    return { accepted: false, reason, receipt: { kind: guardKind, dispatched: false, error: reason,
      expectedFollowThroughStep: DSH_RHINO_VISUAL_REVIEW_TOOL, nextTools: [officialViewport] } } as const;
  }
  const recheck = after.find(c => receipt(c).reviewAvailabilityRecheck === revisionId);
  if (recheck && after.indexOf(view) <= after.indexOf(recheck)) {
    return reject('工具可用性复查需要重新取得当前模型的视口图像。');
  }
  if (Object.keys(args).some(k => !['status','issues','correctionPlan','blockedReason'].includes(k))) return reject('评审参数含有未声明的字段。');
  try {
    const allowAutomaticCorrection = !!(turn.fullAccess && turn.canRefine && !reviewExistingOnly(turn) && !keepsRhinoGeometryUnchanged(turn.userText)
      && !requestsOnlyRhinoReview(turn.userText));
    const assessment = bindSubmittedRhinoVisualReview(args, revisionId, allowAutomaticCorrection);
    if (assessment.status === 'blocked' && reviewToolAvailability.test(assessment.blockedReason) && turn.canRefine && !recheck) {
      return reject('本次外观评审是只读的。当前会话仍有已绑定的建模工具。请获取新视口再评审一次；若能明确提出局部修正，选择 needs_improvement。', revisionId);
    }
    const referenceReview = {writeId:revisionId,viewportCallId:view.id,assessmentCallId:call.id};
    return {accepted:true, referenceReview, correction: assessment.status === 'needs_improvement' && !reviewExistingOnly(turn)
      ? buildRhinoRefinementInstruction(assessment, getRhinoVisualFidelityAssessmentState(prior).improvementCount + 1) : undefined, call:{...call,toolName:internalReview,status:'completed' as const,
      resultJson:JSON.stringify(assessment),completedAt:Date.now()}} as const;
  } catch (error) {
    return reject('未能返回有效的结构化验收。保留当前模型，重新取景后单独调用 rhino_assess_reference_view 修正评审。'
      + '仍有需求内的缺陷时请填 needs_improvement、问题列表和具体修正计划，已核实的事实不要写入 issues。' + String(error));
  }
}

/** Restrict the already authorized catalog. The root separately advertises the local review schema when its handler is wired. */
export function buildDshRhinoProductGuidance<T extends {function:{name:string}}>(
  turn: Pick<DshRhinoTurn,'userText'|'hasReferenceImage'|'resumedRevisionId'> & { conversationId?: string }, offeredTools: readonly T[],
) {
  const components = isExplicitGhComponentsRequest(turn.userText);
  const reviewOnly = reviewExistingOnly(turn);
  const nativePython = turn.conversationId && !components && !reviewOnly ? getRhinoNativeTool('rhino_native_run_python', turn.conversationId) : undefined;
  const extendPython = nativePython && supportsRhinoInputs(nativePython) && offeredTools.some(t => t.function.name === nativePython.name);
  const tools = offeredTools.filter(t => t.function.name !== internalReview && !((components || reviewOnly) && script(t.function.name))
    && (t.function.name !== DSH_RHINO_VISUAL_REVIEW_TOOL || turn.hasReferenceImage))
    .map(t => extendPython ? withRhinoInputs(t, nativePython) : t);
  const officialTool = turn.conversationId && tools.map(tool => getRhinoNativeTool(tool.function.name, turn.conversationId!))
    .find(tool => tool?.transport === 'official-mcp');
  const views = officialTool && requestedRhinoViews(turn.userText);
  const legacyReadonly = tools.some(tool => tool.function.name === inspectHeadless) && !tools.some(tool => tool.function.name === headless);
  const panelNative = !legacyReadonly && !tools.some(tool => tool.function.name === headless)
    && tools.some(tool => tool.function.name.startsWith('rhino_native_'));
  const instructions = [
    legacyReadonly ? 'This is a preserved independent legacy Rhino draft in read-only compatibility mode. Inspect only the bound workpiece with the advertised tools. Do not create, modify, replay or migrate geometry. A fresh preview can support review; the host may export an independently verified saved copy. Report unfinished modeling as unfinished.'
      : officialTool ? buildOfficialRhinoAgentInstruction(officialTool.targetMode || 'draft')
      : panelNative ? buildRhinoPanelAgentInstruction(tools.map(tool => tool.function.name))
        : buildRhinoWorkflowInstruction(turn.userText,{hasReferenceImage:turn.hasReferenceImage}),
    extendPython && OFFICIAL_SCRIPT_GUIDANCE,
    views && views.length > 0 && '完成最后一次修改后，逐个获取并核对以下视角，再提交评审或结束任务。' + describeRhinoViews(views),
    components && 'USER REQUESTS NATIVE GRASSHOPPER COMPONENTS. Build the editable graph using the available native components, solve it and verify the outputs.',
    tools.some(t => t.function.name === 'web_search') && buildWebSearchTurnInstruction(0,new Date().toLocaleDateString('sv-SE'),{semanticDecision:true}),
    'Within this DSH turn, inspect native receipts before finishing. An uncertain dispatched write permits only read-only inspection. A fresh call ID or a changed script does not authorize another write. Preserve the exact error and verified partial results.',
    turn.hasReferenceImage && RHINO_PART_ASSEMBLY_REVIEW_INSTRUCTION,
    turn.hasReferenceImage && RHINO_REFERENCE_REVIEW_SCOPE,
    turn.hasReferenceImage && RHINO_REVIEW_VERDICT_GUIDANCE,
    turn.hasReferenceImage && tools.some(tool => tool.function.name === headless) && (turn.resumedRevisionId
      ? 'The host reopened a verified model in this workspace. Inspect the existing assembly, capture a fresh viewport and review it against the references before any requested refinement. A review alone cannot deliver a requested change.'
      : 'In the isolated Rhino workspace, use headless_build to complete each requested component, checking its structural receipt before the next write. Capture and review the overall viewport after the initial assembly is in place. Once a visual verdict exists, review each refinement before another.'),
    reviewOnly && officialTool ? 'Only inspect the reopened model. Use get_context and list_objects as available, then capture the requested viewport images and submit rhino_assess_reference_view alone. Do not use scripts or change geometry. Report any differences, unavailable checks and remaining improvements. The host handles file delivery.'
      : turn.hasReferenceImage && tools.some(tool => tool.function.name === DSH_RHINO_VISUAL_REVIEW_TOOL)
      && (officialTool && officialTool.targetMode === 'draft' && !turn.resumedRevisionId
        ? 'Build the initial draft in as many verified stages as needed. You may inspect intermediate views before reviewing the assembly. '
        : officialTool && turn.resumedRevisionId ? 'Review the reopened model before editing it. ' : '')
      + 'For review, get a fresh viewport of the bound document. When the next request includes its pixels and the original references, submit rhino_assess_reference_view alone. A needs_improvement verdict allows a targeted correction. Reinspect the new revision.',
  ].filter(Boolean).join('\n');
  return {tools,instructions};
}
const gh2Issues = (report?: Data) => gh2IssueSummary({issues:Array.isArray(report?.issues) ? report.issues.map(record) : []});

function gh2OutputsMatch(audit: ChatToolCall) {
  const r = receipt(audit), report = record(r.gh2Verification), args = argsOf(audit);
  return audit.status === 'completed' && !r.reusedCompletedReceipt && r.source === 'rhino'
    && report.version === 1 && report.status === 'passed' && report.graphChanged === false
    && report.previewAvailable === true && Array.isArray(report.issues) && !report.issues.length
    && Array.isArray(report.outputs) && sameIds(args.geometryOutputIds, report.outputs.map(row => record(row).id))
    && report.outputs.every(row => {
      const item = record(row), types = Object.keys(record(item.rawItemTypes));
      return positive(item.items) && item.validGeometryItems === item.items && item.invalidGeometryItems === 0
        && types.length > 0 && types.every(name => !name.includes('Python.Runtime.PyObject'));
    })
    && (report.componentIds === undefined || sameIds(args.componentIds, report.componentIds));
}

function gh1OutputsMatch(audit: ChatToolCall) {
  const r = receipt(audit), report = record(r.ghVerification);
  return audit.status === 'completed' && !r.reusedCompletedReceipt && r.source === 'rhino' && report.version === 1
    && report.status === 'passed' && report.documentWrites === false && Array.isArray(report.components)
    && sameIds(argsOf(audit).componentIds, report.components.map(c => record(c).componentId))
    && report.components.every(c => {
      const row = record(c);
      return row.status === 'passed' && row.phase === 'Computed' && Array.isArray(row.errors) && !row.errors.length
        && record(row.guard).status === 'passed' && Array.isArray(row.geometry) && row.geometry.length > 0
        && row.geometry.every(part => record(part).valid === true && record(part).solid === true && record(part).orientation === 'Outward');
    });
}

function gh2AuditPassed(calls: ChatToolCall[], turn: DshRhinoTurn) {
  const state = gh2CompletionState(calls, name => stagedName(turn, name));
  const audit = [...calls].reverse().find(c => c.toolName === GH2_VERIFY_MODEL_TOOL);
  if (!state?.passed || !audit || !gh2OutputsMatch(audit)) return false;
  const report = state.report!;
  const index = calls.indexOf(audit);
  const repair = calls.slice(0,index).reverse().find(c => c.toolName === GH2_REPAIR_OUTPUTS_TOOL && c.status === 'completed');
  if (repair && (argsOf(repair).expectedDocumentId !== report.documentId
    || !calls.slice(calls.indexOf(repair)+1,index).some(c => c.toolName === 'rhino_native_g2_solve_canvas' && c.status === 'completed'))) return false;
  const writer = calls.find(c => c.id === state.latestWriteId);
  if (writer && receipt(writer).documentId !== undefined && receipt(writer).documentId !== receipt(audit).documentId) return false;
  return true;
}

const graphRead = 'rhino_native_g1_get_canvas_graph';
const graphSolve = 'rhino_native_g1_solve_graph';
const graphEdits = new Set(['rhino_native_g1_apply_graph', 'rhino_native_g1_connect', 'rhino_native_g1_connect_many']);

function structuredSolveFailure(call: ChatToolCall) {
  if (isStructuredGhSolveFailure(call)) return call;
  const body = receipt(call).content;
  if (typeof body !== 'string') return;
  const nested = { ...call, resultJson: body };
  if (isStructuredGhSolveFailure(nested)) return nested;
}

function boundRead(turn: DshRhinoTurn, call: ChatToolCall, documentId?: unknown) {
  const value = receipt(call);
  return readOnly(turn, call.toolName) && call.status === 'completed' && value.source === 'rhino'
    && positive(value.documentId) && (documentId === undefined || documentId === value.documentId)
    && !value.reusedCompletedReceipt && !value.error && !value.isError
    && (value.content === undefined || (typeof value.content === 'string' && !/^(?:|\{\s*\}|\[\s*\]|null)$/.test(value.content.trim())));
}

function boundGraphRead(turn: DshRhinoTurn, call: ChatToolCall, documentId?: unknown) {
  if (call.toolName !== graphRead || !boundRead(turn, call, documentId)) return false;
  const value = receipt(call);
  const graph = typeof value.content === 'string' ? parse(value.content) : value;
  return (Array.isArray(graph.objects) || Array.isArray(graph.components)) && Array.isArray(graph.wires);
}

function confirmedScriptFailure(call: ChatToolCall) {
  const r = receipt(call), proof = record(r.geometryVerification);
  // Empty geometry can still have layer edits. Its bound recovery below is
  // the only path allowed to authorize a correction.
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

function confirmedBooleanFailure(call: ChatToolCall) {
  return confirmedScriptFailure(call) ? rhinoBooleanDifferenceFailureLine(call) : undefined;
}

function verifiedEmptyDraftFailure(call: ChatToolCall) {
  const proof = record(receipt(call).geometryVerification);
  return proof.verifiedEmptyDraft === true && proof.beforeObjectCount === 0 && proof.afterObjectCount === 0
    && confirmedScriptFailure(call);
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

// A completed script invocation with an error lets the model decide how to
// continue on the same target. It says nothing about geometry or completion.
function recoveryTarget(turn: DshRhinoTurn, call: ChatToolCall) {
  const verified = confirmedScriptTarget(call);
  if (verified) return verified;
  if (call.status !== 'error' || !officialDraftScript(call.toolName) || !turn.fullAccess) return;
  const r = receipt(call), failure = record(r.terminalScriptFailure);
  if (failure.version !== 1 || failure.toolCallId !== call.id || r.outcomeUnknown || r.cancelled
    || r.officialTargetMismatch || r.reusedCompletedReceipt || r.resultOmitted || r.writeBlocked
    || r.inspectionFailed || r.checkpointFailed || r.dispatched === false || isRhinoUnconfirmedWriteFailure(call)) return;
  const target = activeRhinoScriptTarget(turn.conversationId, failure.target);
  if (target?.documentId === turn.officialDocumentId) return target;
}

function unchangedDraftFailure(call: ChatToolCall) {
  return confirmedScriptTarget(call)?.owned === true;
}

const draftList = 'rhino_native_list_objects';
const draftContext = 'rhino_native_get_context';

// A filtered page can be useful to the model without constituting a full
// inventory. It must not consume the only opportunity to inspect the draft.
function officialInventory(call: ChatToolCall, expected: unknown): 'complete' | 'partial' | 'invalid' {
  const result = receipt(call);
  if (result.officialMcp !== true || typeof result.content !== 'string' || typeof expected !== 'number'
    || !Number.isSafeInteger(expected) || expected < 0 || result.resultOmitted || result.outcomeUnknown || result.cancelled
    || result.officialTargetMismatch || result.inspectionFailed || result.writeBlocked) return 'invalid';
  const envelope = parse(result.content), payload = record(envelope.payload);
  if (envelope.error || payload.error || envelope.isError || payload.isError) return 'invalid';
  if (call.toolName === draftContext) return record(payload.document).objectCount === expected ? 'complete' : 'invalid';
  const objects = Array.isArray(envelope.payload) ? envelope.payload : payload.objects;
  if (call.toolName !== draftList || !Array.isArray(objects)
    || (payload.truncated !== undefined && typeof payload.truncated !== 'boolean')) return 'invalid';
  if (payload.truncated || Object.entries(argsOf(call)).some(([key, value]) => {
    if (key === 'includeHidden' || key === 'includeLocked') return value !== true;
    if (key === 'offset') return value !== 0;
    if (key === 'limit') return !positive(value) || Number(value) < expected;
    return true;
  })) return 'partial';
  if (objects.length !== expected || [payload.count, payload.totalCount].some(count => count !== undefined && count !== expected))
    return 'invalid';
  const ids = objects.map(o => record(o).id);
  return ids.every(guid) && new Set(ids.map(id => id.toLowerCase())).size === expected ? 'complete' : 'invalid';
}

function inspectionOptions(turn: DshRhinoTurn, failed: ChatToolCall) {
  // The official MCP catalog has no legacy panel aliases. Only suggest reads
  // that can actually satisfy this failure's inspection requirement.
  const official = getRhinoNativeTool(failed.toolName, turn.conversationId)?.transport === 'official-mcp';
  const inventory = verifiedEmptyDraftFailure(failed) || !!confirmedScriptTarget(failed);
  const eligible = (name: string) => readOnly(turn, name) && isRhinoFailureInspectionTool(name, failed)
    && (!inventory || name === 'rhino_native_get_context' || name === 'rhino_native_list_objects');
  const preferred = ['rhino_native_get_context', 'rhino_native_snapshot_document_geometry', 'rhino_native_list_objects',
    ...(official ? [] : ['rhino_list_objects', 'rhino_get_context'])].filter(eligible);
  return preferred.length ? preferred : getRhinoNativeTools(turn.conversationId).map(tool => tool.name).filter(eligible);
}

function scriptFailureSummary(call: ChatToolCall, inspected = false) {
  const failure = record(receipt(call).terminalScriptFailure);
  if (failure.version === 1) {
    const state = failure.documentState === 'changed'
      ? `前后快照显示新增 ${failure.addedCount} 个、修改 ${failure.changedCount} 个、删除 ${failure.deletedCount} 个对象。`
      : '尚未核实本次脚本对文档的影响。';
    return readableRhinoMcpFailure(receipt(call)) + '\n' + state + '请根据当前状态自行判断如何继续，保留已完成的工作。';
  }
  if (record(receipt(call).geometryVerification).attemptedMutationUnchanged === true)
    return '脚本已返回，但前后快照确认几何没有变化。请查看脚本输出，定位提前退出或未写入的步骤。'
      + '先在内存中检查构造结果、闭合性和朝向，再仅补做缺失部分。';
  if (verifiedEmptyDraftFailure(call)) {
    const detail = readableRhinoMcpFailure(receipt(call));
    const hint = detail.includes("'NoneType' object has no attribute 'IsValid'")
      ? '构造返回了空值。逐步检查返回值和数组元素，先判空再访问 IsValid，记录失败步骤和索引。' : '';
    return detail + '\n' + hint + '前后检查均为 0 个对象，尚无可导出的模型。';
  }
  if (confirmedScriptTarget(call)?.owned === false) return readableRhinoMcpFailure(receipt(call)).replace(/。$/, '')
    + '。同一 Rhino 文档的前后快照确认对象几何未变。';
  if (unchangedDraftFailure(call)) return readableRhinoMcpFailure(receipt(call)).replace(/。$/, '')
    + '。原草稿的 ' + record(receipt(call).geometryVerification).afterObjectCount + ' 个对象几何未变，'
    + (inspected ? '已核对当前文档。' : '修正前需核对当前属性。');
  const line = confirmedBooleanFailure(call);
  if (!line) return String(receipt(call).error || uncertain(call));
  const empty = record(receipt(call).geometryVerification).afterObjectCount === 0;
  return `脚本第 ${line} 行检查布尔差集时，没有得到预期的单个可用实体。` +
    (empty ? '回读确认当前文档里有 0 个对象，尚无可导出的模型。' : '回读确认这次操作没有改变现有几何。');
}

const draftScript = 'rhino_native_run_python';
const officialDraftScript = (name: string) => name === draftScript || name === 'rhino_native_run_csharp';
// Only a new, owned draft with a confirmed error, verified checkpoint and a
// fresh original-document read can enter the host's append-only repair path.
function partialRecovery(turn: DshRhinoTurn, calls: ChatToolCall[], index: number, candidate?: ChatToolCall):
  { reason: string; instruction?: string; nextTools?: string[]; terminal?: boolean; resolved?: boolean } | undefined {
  const failed = calls[index];
  if (!turn.fullAccess || turn.resumedRevisionId || failed?.toolName !== draftScript || failed.status !== 'error'
    || keepsRhinoGeometryUnchanged(turn.userText) || requestsOnlyRhinoReview(turn.userText)
    || !getRhinoNativeTool(draftContext, turn.conversationId)?.readOnly || isRhinoUnconfirmedWriteFailure(failed)) return;
  const r = receipt(failed);
  if (!r.partialWriteEvidence || r.cancelled || r.outcomeUnknown || r.reusedCompletedReceipt) return;
  const partial = officialPartialWrite(turn.conversationId, turn.messageId, failed.id, r.partialWriteEvidence);
  const repair = partial?.repair;
  if (!partial || !repair || partial.evidence.documentId !== turn.officialDocumentId) return;
  const later = calls.slice(index + 1).filter(c => isRhino(c.toolName) && c.status !== 'pending');
  const summary = failedWriteSummary(turn, failed, later);
  const stop = (error: string) => ({ reason: summary + '\n' + error, terminal: true });
  const inspect = (reason: string) => ({ reason, nextTools: [draftContext] });
  const originalCount = partial.evidence.afterObjectCount;
  const empty = partial.evidence.emptyGeometryVerified;
  if (empty && (originalCount !== 0 || record(r.geometryVerification).emptyGeometryVerified !== true))
    return stop('当前零对象回执与原生核验不一致，不能继续补做。');
  let inspected = false, edited = false;
  for (const call of later) {
    if (guardReceipt(call)) continue;
    const result = receipt(call);
    if (call.status !== 'completed' || !partial.matchesTarget(result.officialTarget) || result.documentId !== turn.officialDocumentId
      || result.outcomeUnknown || result.cancelled || result.resultOmitted || result.reusedCompletedReceipt || result.error || result.isError)
      return stop('未收到匹配原草稿的有效回执，已停止补做。');
    if (readOnly(turn, call.toolName)) {
      if (call.toolName !== draftContext) continue;
      const document = record(record(parse(String(result.content)).payload).document);
      if (!repair.inspected(call.id) || !boundRead(turn, call, turn.officialDocumentId)
        || empty && document.layerCount !== partial.evidence.emptyGeometryLayerCount
        || officialInventory(call, edited ? repair.verifiedCount : originalCount) !== 'complete')
        return stop('只读核对未通过，已停止补做。');
      if (edited) return { reason: '', resolved: true };
      inspected = true;
      continue;
    }
    const proof = record(result.geometryVerification);
    const verified = empty ? result.emptyRetryOf === failed.id && result.emptyRetryVerified === true
      : result.repairOf === failed.id && result.repairVerified === true;
    if (!inspected || edited || call.toolName !== draftScript || call.id !== repair.dispatched
      || !verified || !structuralProof(turn, call) || proof.beforeObjectCount !== originalCount
      || proof.afterObjectCount !== repair.verifiedCount || proof.changedCount !== 0 || proof.deletedCount !== 0 || !positive(proof.addedCount))
      return stop('补做未通过原有对象和新增零件检查。');
    edited = true;
  }
  if (edited) return inspect('补做已提交，尚未验收。用 rhino_native_get_context 复核同一文档，应有 ' + repair.verifiedCount + ' 个对象。');
  if (!inspected) return inspect(summary + '\n先单独调用 rhino_native_get_context 检查原草稿，核实后可定向补做。');
  const instruction = empty
    ? `同一工作件已核实有 0 个对象、${partial.evidence.emptyGeometryLayerCount} 个图层。请复用已有图层，禁止重新创建或修改图层。`
      + (partial.evidence.missingName ? `请显式定义或导入 ${partial.evidence.missingName}。Rhino 几何类型用 import Rhino.Geometry as rg 和限定名（如 rg.Brep），不要用星号导入。`
        : `不要再次调用不可用的 ${partial.evidence.missingType}.${partial.evidence.missingMember}。`)
      + '请在内存中用已核实的替代接口构建几何，检查有效性，单独用 rhino_native_run_python 和文档 Objects.Add 系列方法补建一次，然后单独用 rhino_native_get_context 核实数量。'
    : '原草稿已核实。保留已有零件，只能用 rhino_native_run_python 单独补做一次缺失的实体。'
      + '原零件包围盒和单位为 ' + JSON.stringify({ parts: repair.parts, units: repair.units }) + '。' + RHINO_REPAIR_INSTRUCTION;
  if (!candidate) return { reason: summary + '\n已核对原草稿，缺失的零件还没有补齐。', instruction, nextTools: [draftScript] };
  const args = argsOf(candidate);
  if (candidate.toolName !== draftScript || Object.keys(args).length !== 1 || isUnchangedRhinoFailureReplay(failed, draftScript, args))
    return { reason: '禁止重放原脚本或改用其他写入工具。' + instruction };
  const invalid = empty ? emptyDraftCorrectionIssue(args.script, partial.evidence.missingMember, partial.evidence.missingName) : inspectRhinoRepairScript(args.script);
  return { reason: invalid ? invalid + ' ' + instruction : '' };
}

type RecoveryStep = {
  reason: string;
  nextTools?: string[];
  needsContext?: boolean;
  terminal?: boolean;
  verifyCallId?: string;
  nextFailureId?: string;
  verifiedRepairId?: string;
};

// A recovery is derived from the ordered native receipts. A successful read never
// promotes an uncertain dispatch into a retryable write.
function recovery(turn: DshRhinoTurn, calls: ChatToolCall[], index: number, candidate?: ChatToolCall): RecoveryStep | undefined {
  const failed = calls[index];
  const partial = partialRecovery(turn, calls, index, candidate);
  if (partial) return partial;
  const gh = structuredSolveFailure(failed);
  const target = recoveryTarget(turn, failed);
  const scriptFailure = !!target || confirmedScriptFailure(failed);
  if ((!gh && !scriptFailure) || isRhinoUnconfirmedWriteFailure(failed)) return;
  const proof = record(receipt(failed).geometryVerification);
  const bound = !!target;
  const terminalFailure = bound && !!receipt(failed).terminalScriptFailure;
  const mode = target?.owned === false ? 'live' : 'draft';
  const tool = getRhinoNativeTool(failed.toolName, turn.conversationId);
  if ((terminalFailure || proof.unchangedDraftTarget || proof.unchangedLiveTarget) && (!bound || !turn.fullAccess
    || tool?.transport !== 'official-mcp' || tool.targetMode !== mode || target.documentId !== turn.officialDocumentId
    || keepsRhinoGeometryUnchanged(turn.userText) || requestsOnlyRhinoReview(turn.userText)))
    return { reason: scriptFailureSummary(failed), terminal: true };
  if (gh && calls.slice(0, index).some(structuredSolveFailure)) return { reason: summarizeGhSolveFailure(gh), terminal: true };
  const reason = gh ? summarizeGhSolveFailure(gh) : scriptFailureSummary(failed);
  const later = calls.slice(index + 1).filter(call => !guardReceipt(call) && call.status !== 'pending');
  const documentId = gh ? receipt(failed).documentId : target?.documentId ?? proof.documentId;
  const inventory = bound || verifiedEmptyDraftFailure(failed);
  const inspectionTool = (name: string) => gh ? name === graphRead
    : (!inventory || name === draftContext || name === draftList) && isRhinoFailureInspectionTool(name, failed);
  const verifiedRead = (call: ChatToolCall, expectedDocument?: unknown) => gh
    ? boundGraphRead(turn, call, expectedDocument)
    : boundRead(turn, call, expectedDocument) && isFreshRhinoFailureInspection(call, failed)
      && (!bound || sameOfficialRhinoTarget(target, receipt(call).officialTarget));
  // Measurements and pre-dispatch rejections do not start a new revision.
  // A real write always separates the two inventories, even when counts match.
  const isWrite = (call: ChatToolCall, expectedDocument: unknown) => stagedName(turn, call.toolName)
    && !(bound && isLocalRhinoScriptRejection(call, receipt(call)))
    && (gh || !verifiedGeometryQuery(call) || receipt(call).documentId !== expectedDocument
      || bound && !sameOfficialRhinoTarget(target, receipt(call).officialTarget));
  const findInspection = (sequence: ChatToolCall[], expectedCount: unknown, expectedDocument: unknown, nativeProof = false):
    { read?: ChatToolCall; invalid?: boolean; partial?: boolean } => {
    let read: ChatToolCall | undefined, partial = false;
    for (const call of sequence) {
      if (inventory && isWrite(call, expectedDocument)) return read || nativeProof ? { read } : { invalid: true };
      if (!readOnly(turn, call.toolName) || !inspectionTool(call.toolName)) continue;
      if (!verifiedRead(call, expectedDocument)) return { invalid: true };
      if (!inventory) return { read: call };
      const state = officialInventory(call, expectedCount);
      if (state === 'invalid') return { invalid: true };
      if (state === 'partial') partial = true;
      else read = call;
    }
    return { read, partial };
  };
  const inspectionStep = (partial?: boolean) => {
    const tools = gh ? [graphRead] : inspectionOptions(turn, failed);
    return partial && tools.includes(draftContext) ? { nextTools: [draftContext], needsContext: true } : { nextTools: tools };
  };
  // A fresh observation after an unverified failure is useful even if the
  // count differs. Only a later successful edit can prove a repair.
  const { read: inspection, partial: limited, invalid } = terminalFailure
    ? { invalid: later.some(c => receipt(c).officialTargetMismatch
      || isRhino(c.toolName) && receipt(c).officialTarget && !sameOfficialRhinoTarget(target, receipt(c).officialTarget)) }
    : findInspection(later, proof.afterObjectCount, documentId, bound);
  if (invalid) return { reason: 'Rhino 只读检查未完成。\n' + reason, terminal: true };
  if (!inspection && !bound) return { reason: (limited ? '对象列表只涵盖部分范围，请核对原草稿的完整对象数量。' : '尚未成功检查 Rhino 当前状态。')
      + '\n' + reason, ...inspectionStep(limited) };
  const inspectedDocument = inspection ? receipt(inspection).documentId : documentId;
  const writes = later.slice(inspection ? later.indexOf(inspection) + 1 : 0).filter(call => isWrite(call, inspectedDocument));
  const edit = writes[0];
  // Both script tools run in the same pinned official session.
  const corrections = bound ? [failed.toolName, ...getRhinoNativeTools(turn.conversationId)
    .filter(tool => tool.name !== failed.toolName && officialDraftScript(tool.name)
      && tool.transport === 'official-mcp' && tool.targetMode === mode && !tool.readOnly)
    .map(tool => tool.name)] : [failed.toolName];
  const permitsEdit = (call: ChatToolCall) => gh
    ? graphEdits.has(call.toolName) && Object.keys(argsOf(call)).length > 0
    : corrections.includes(call.toolName) && !calls.slice(0,index+1).some(attempt =>
      (confirmedScriptFailure(attempt) || receipt(attempt).terminalScriptFailure)
        && isUnchangedRhinoFailureReplay(attempt, call.toolName, argsOf(call)));
  if (!edit) return candidate && permitsEdit(candidate)
    ? { reason: '' }
    : { reason: (candidate ? '请根据具体错误调整操作，避免原样重放。' : '可根据诊断定向修正。') + '\n'
        + (bound ? scriptFailureSummary(failed, true) : reason),
      nextTools: gh ? [...graphEdits] : corrections };
  // A changed attempt can itself fail. Hand off only within the same document.
  if (scriptFailure && permitsEdit(edit) && (bound
    ? sameOfficialRhinoTarget(target, recoveryTarget(turn, edit))
    : (confirmedBooleanFailure(edit) || verifiedEmptyDraftFailure(edit))
      && record(receipt(edit).geometryVerification).documentId === inspectedDocument)) return { reason: '', nextFailureId: edit.id };
  if (!permitsEdit(edit) || edit.status !== 'completed' || receipt(edit).error || receipt(edit).isError
    || (bound && !sameOfficialRhinoTarget(target, receipt(edit).officialTarget))
    || receipt(edit).reusedCompletedReceipt || (gh
      ? receipt(edit).source !== 'rhino' || receipt(edit).documentId !== inspectedDocument
      : !structuralProof(turn, edit) || record(receipt(edit).geometryVerification).documentId !== inspectedDocument)) {
    const detail = confirmedBooleanFailure(edit) ? scriptFailureSummary(edit) : String(receipt(edit).error || reason);
    return { reason: 'Rhino 定向修正未通过。\n' + detail, terminal: true };
  }
  let verifyAfter = edit;
  if (gh) {
    const solve = writes[1];
    if (!solve) return { reason: candidate?.toolName === graphSolve ? '' : '图已修正，待重新求解一次。\n' + reason, nextTools: [graphSolve] };
    const value = receipt(solve);
    const failure = structuredSolveFailure(solve);
    if (solve.toolName !== graphSolve || solve.status !== 'completed' || failure || value.error || value.isError
      || value.reusedCompletedReceipt || value.source !== 'rhino' || value.documentId !== inspectedDocument
      || (value.solved ?? parse(String(value.content)).solved) !== true) {
      return { reason: failure ? summarizeGhSolveFailure(failure) : '修正后的 Grasshopper 求解未通过。\n' + reason, terminal: true };
    }
    verifyAfter = solve;
  }
  const verify = findInspection(later.slice(later.indexOf(verifyAfter) + 1), record(receipt(edit).geometryVerification).afterObjectCount, inspectedDocument);
  if (verify.invalid) return { reason: '修正后的只读验证未通过。\n' + reason, terminal: true };
  if (!verify.read) return { reason: '修正后仍需进行只读验证。\n' + reason, terminal: false, verifyCallId: verifyAfter.id,
    ...inspectionStep(verify.partial) };
  return { reason: '', verifiedRepairId: edit.id };
}

// Follow the exact sequence of bound inspections and changed attempts. A
// different script language is fine, but an unrelated success cannot resolve it.
export function hasVerifiedRhinoScriptRepair(turn: DshRhinoTurn, failedId: string): boolean {
  const calls = currentCalls(turn);
  let index = calls.findIndex(c => c.id === failedId);
  if (index < 0) return false;
  const denied = guardReceipt(calls[index]) ? index : -1;
  if (denied >= 0) {
    const id = receipt(calls[index]).awaitingDraftReadFor;
    if (!officialDraftScript(calls[index].toolName) || typeof id !== 'string' || !id) return false;
    index = calls.findIndex(c => c.id === id);
    if (index >= denied) return false;
  }
  while (index >= 0 && recoveryTarget(turn, calls[index])) {
    const state = recovery(turn, calls, index);
    if (!state || state.reason) return false;
    if ('verifiedRepairId' in state && state.verifiedRepairId)
      return calls.findIndex(c => c.id === state.verifiedRepairId) > Math.max(index, denied);
    if (!('nextFailureId' in state) || !state.nextFailureId) return false;
    const next = calls.findIndex(c => c.id === state.nextFailureId);
    if (next <= index) return false;
    index = next;
  }
  return false;
}

export function dshRhinoTerminalRecoveryIssue(turn: DshRhinoTurn) {
  const calls = currentCalls(turn);
  for (const [index, call] of calls.entries()) {
    const issue = inspectionIssue(call);
    if (issue) return issue;
    const state = recovery(turn, calls, index);
    if (state?.terminal) return state.reason;
  }
}

const officialReviewReminder = 'official-reference-review';

function awaitingOfficialReview(turn: DshRhinoTurn, calls: ChatToolCall[]) {
  const waiting = [...calls].reverse().find(c => c.toolName === 'finish_task' && c.status === 'error'
    && receipt(c).kind === 'awaiting_rhino_model_repair' && (receipt(c).repairFor === officialReviewReminder
      || turn.hasReferenceImage && String(receipt(c).repairFor).startsWith(officialReviewReminder + ':')));
  return !!waiting && !calls.slice(calls.indexOf(waiting) + 1).some(c => c.toolName === internalReview
    && c.status === 'completed' && c.id === turn.referenceReview?.assessmentCallId);
}

// A correction requested too early was never dispatched. Retire only that
// specific denial after the bound read, changed edit and verification succeed.
function resolvedDraftInspectionGuard(turn: DshRhinoTurn, calls: ChatToolCall[], index: number) {
  const skipped = calls[index];
  if (!officialDraftScript(skipped.toolName) || !guardReceipt(skipped)) return false;
  return hasVerifiedRhinoScriptRepair({ ...turn, calls }, skipped.id);
}

// Analysis runs outside the bound document. It can justify continuing a
// promised first build but never acts as evidence of a Rhino write.
export function completedDraftWorkspaceStep(call: ChatToolCall) {
  if (call.status !== 'completed') return false;
  const r = receipt(call);
  if (r.source !== 'dsh-native' || r.nativeTool !== call.toolName || r.dispatched === false
    || r.cancelled || r.pending || r.timedOut || r.aborted || r.outcomeUnknown || r.error || r.isError
    || r.resultOmitted || r.commandFailed || r.executionConfirmedStopped === false) return false;
  if (call.toolName === 'run_command') return r.kind === 'foreground' && r.exitCode === 0 && r.signal == null
    && typeof r.cwd === 'string' && !!r.cwd && !record(r.sandbox).denied && !record(r.sandbox).runnerFailed;
  return ['load_workspace_dependencies', 'import_attachment', 'inspect_cad', 'read', 'write', 'edit', 'read_image', 'view_image'].includes(call.toolName);
}

// Retain the failed call in history. A later calculation may change command
// and arguments, but must finish in the same workspace before native readback.
export function hasReplacedDraftCalculation(turn: DshRhinoTurn, failed: ChatToolCall) {
  if (failed.toolName !== 'run_command' || !turn.fullAccess || !turn.officialDocumentId
    || !failedIntermediateStep(failed)) return false;
  const r = receipt(failed);
  if (r.executionConfirmedStopped === false || r.pending) return false;
  const calls = currentCalls(turn);
  const index = calls.indexOf(failed);
  if (index < 0) return false;
  const replacement = calls.findIndex((c, i) => i > index && c.toolName === failed.toolName
    && completedDraftWorkspaceStep(c) && receipt(c).cwd === r.cwd);
  return replacement > index && !!savedOfficialDraftCount(calls.slice(replacement + 1), turn.conversationId, turn.officialDocumentId);
}

// A successful finish_task terminates the native loop. Give a verified official
// revision one chance to supply the missing read-only evidence before that.
export function pendingOfficialRhinoReview(turn: DshRhinoTurn, sameRoundViewportId?: string) {
  if (!officialReadViewport(turn, officialViewport)
    || /(?:不要|禁止|不用|无需|不必|不需要|别)\s*(?:再|自动)?(?:预览|截[图屏]|评审|验收|复核)|先停|停下|暂停|停止|到此为止|\b(?:stop|pause|(?:do not|don't|no|without) (?:review|preview|(?:take )?screenshots?))\b/iu.test(rhinoUserRequest(turn.userText))) return;
  // A refused early verdict has not run anything. It remains in final
  // acceptance until a later review supersedes it, but cannot prevent capture.
  const calls = currentCalls(turn).filter(c => !(guardReceipt(c) && c.toolName === DSH_RHINO_VISUAL_REVIEW_TOOL
    && receipt(c).expectedFollowThroughStep === DSH_RHINO_VISUAL_REVIEW_TOOL));
  const write = reviewRevision(turn, calls)?.write;
  if (!write || !script(write.toolName) || !structuralProof(turn, write)) return;
  const missing = missingOfficialViews(turn, calls, write);
  if (!turn.hasReferenceImage && !missing.length) return;
  const failedCallId = officialReviewReminder + ':' + write.id + ':' + missing.join(',');
  if (calls.some(c => c.toolName === 'finish_task' && c.status === 'error'
    && receipt(c).kind === 'awaiting_rhino_model_repair' && receipt(c).repairFor === failedCallId)) return;
  if (assessDshRhinoFinal({ ...turn, calls }).reason !== (missing.length ? requestMissingViews(turn, missing) : needsReview)) return;
  const recoveredViews = assessOfficialViewport(turn, calls, [write])?.nonBlockingViewportIds;
  if (calls.some((c, i) => c.status !== 'completed' && !partialRecovery(turn, calls, i)?.resolved
    && !hasReplacedDraftCalculation(turn, c)
    && !recoveredViews?.includes(c.id)
    && !(c.toolName === 'finish_task' && c.status === 'error' && receipt(c).kind === 'awaiting_rhino_model_repair')
    && !(i < calls.indexOf(write) && recoveryTarget(turn, c) && recovery(turn, calls, i)?.reason === '')
    && !resolvedDraftInspectionGuard(turn, calls, i)
    && !(i < calls.indexOf(write) && isLocalRhinoScriptRejection(c, receipt(c)) && matchesCorrection(c, write)))) return;
  const saved = receipt(write), target = record(saved.officialTarget);
  const mode = getRhinoNativeTool(officialViewport, turn.conversationId)?.targetMode;
  const count = record(saved.geometryVerification).afterObjectCount;
  const checkpoint = record(saved.checkpoint);
  if (!mode || target.owned !== (mode === 'draft') || target.documentId !== turn.officialDocumentId
    || !sameOfficialRhinoTarget(target, target) || !positive(count)) return;
  if (mode === 'draft' && (!hasOfficialRhinoBuild([write]) || checkpoint.mode !== 'draft' || checkpoint.error
    || checkpoint.checkpointFailed || checkpoint.resultOmitted || checkpoint.reusedCompletedReceipt
    || !sameOfficialRhinoTarget(target, checkpoint.target) || record(checkpoint.readback).objectCount !== count
    || typeof saved.operationId !== 'string' || !saved.operationId || checkpoint.operationId !== saved.operationId + ':checkpoint')) return;
  const since = calls.slice(calls.indexOf(write));
  if (since.some(c => {
    if (c.toolName === internalReview) return true;
    if (!isRhino(c.toolName) || c.toolName === RHINO_MODELING_SKILL_RESOURCE_TOOL || recoveredViews?.includes(c.id)) return false;
    const r = receipt(c);
    return r.source !== 'rhino' || r.officialMcp !== true || !sameOfficialRhinoTarget(target, r.officialTarget)
      || r.documentId !== turn.officialDocumentId || r.cancelled || r.outcomeUnknown || r.resultOmitted || r.reusedCompletedReceipt
      || r.writeBlocked || r.inspectionFailed || r.officialTargetMismatch || r.error || r.isError;
  })) return;
  if (missing.length) return { failedCallId, nextTools: [officialViewport], instruction: requestMissingViews(turn, missing) };
  const delivered = since.some(c => c.id === sameRoundViewportId && c.toolName === officialViewport && freshView(c, turn.officialDocumentId));
  return { failedCallId, nextTools: [delivered ? DSH_RHINO_VISUAL_REVIEW_TOOL : officialViewport],
    instruction: '当前几何已核实，仅缺参考图外观验收。请保留现有模型，只读核对，不要重放脚本或重新建模。'
      + (delivered ? '请用刚返回的视口图像' : '先单独调用 ' + officialViewport + ' 获取同一文档的新图像，保留用户指定的视角。收到图像后')
      + '对照原参考图，下一轮单独提交 ' + DSH_RHINO_VISUAL_REVIEW_TOOL + '。若无法核实，请如实报告缺项。' };
}

function canRefineOfficialDraft(turn: DshRhinoTurn) {
  const tool = getRhinoNativeTool(draftScript, turn.conversationId);
  return turn.fullAccess && turn.canRefine && positive(turn.officialDocumentId)
    && tool?.transport === 'official-mcp' && tool.targetMode === 'draft' && isRhinoVisualRefinementTool(tool)
    && !keepsRhinoGeometryUnchanged(turn.userText) && !requestsOnlyRhinoReview(turn.userText) && !reviewExistingOnly(turn)
    && (isRhinoDocumentWriteRequest(turn.userText) || requiresRhinoContinuationWrite(turn.userText));
}

// finish_task deduplicates by failedCallId. After a partial inventory, give the
// required context read its own bounded reminder, never one per page.
function inventoryReminder(step: Pick<RecoveryStep, 'nextTools' | 'needsContext'>) {
  return {
    suffix: step.needsContext ? ':context' : '',
    tool: step.nextTools?.includes(draftContext) ? draftContext : draftList + ' 获取无筛选、未截断的完整清单并',
  };
}

// Never infer object IDs or repeat a submitted write.
export function pendingRhinoModelRepair(turn: DshRhinoTurn) {
  const calls = currentCalls(turn);
  const partialIndex = calls.findIndex(c => c.toolName === draftScript && c.status === 'error' && receipt(c).partialWriteEvidence);
  if (partialIndex >= 0) {
    const step = partialRecovery(turn, calls, partialIndex);
    if (step?.nextTools) return { failedCallId: calls[partialIndex].id, nextTools: step.nextTools, instruction: step.instruction ?? step.reason, partial: true };
  }
  if (turn.referenceReview && canRefineOfficialDraft(turn)) {
    const revision = reviewRevision(turn, calls);
    const review = revision && reviewAfter(turn, calls, revision.write);
    if (review?.status === 'needs_improvement' && !writeBlocker(turn, calls)) {
      const state = getRhinoVisualFidelityAssessmentState(calls);
      if (!state.exhausted) return { failedCallId: turn.referenceReview.assessmentCallId,
        nextTools: [draftScript], instruction: buildRhinoRefinementInstruction(review, state.improvementCount), automatic: true };
    }
  }
  // A successful correction is itself the last write. Keep its original
  // failure in scope until the post-write inventory has also passed.
  const previousFailure = [...calls].reverse().find(c => recoveryTarget(turn, c));
  if (previousFailure) {
    const pending = recovery(turn, calls, calls.indexOf(previousFailure));
    if (pending && 'verifyCallId' in pending && pending.verifyCallId && pending.nextTools?.length) {
      const reminder = inventoryReminder(pending);
      return { failedCallId: pending.verifyCallId + ':verify' + reminder.suffix, nextTools: pending.nextTools, automatic: true,
        instruction: `修正脚本已执行。请调用 ${reminder.tool} 核对同一文档的对象数量，再取景验收。不要重复写入。` };
    }
  }
  const failed = [...calls].reverse().find(c => stagedName(turn,c.toolName) && !guardReceipt(c) && !verifiedGeometryQuery(c));
  if (!failed) return;
  const index = calls.indexOf(failed);
  // Local argument failures never reached the editor. A corrected plan is still
  // subject to the normal dispatch guard, including the preceding inspection.
  if (isLocalRhinoScriptRejection(failed, receipt(failed)) && correctionTool(failed) === failed.toolName
    && turn.fullAccess && positive(turn.officialDocumentId) && !keepsRhinoGeometryUnchanged(turn.userText)
    && !requestsOnlyRhinoReview(turn.userText) && getRhinoNativeTool(failed.toolName, turn.conversationId)?.transport === 'official-mcp') {
    const prior = calls.slice(0, index);
    if (prior.some((c,i) => {
      if (inconsistentScriptResult(turn, c)) return true;
      if (isLocalRhinoScriptRejection(c, receipt(c))) return false;
      if (isRhinoUnconfirmedWriteFailure(c) || receipt(c).partialWriteEvidence && !recoveryTarget(turn, c)) return true;
      const state = recovery(turn, calls, i);
      return !!state?.reason && !state.nextTools?.includes(failed.toolName);
    })) return;
    return { failedCallId: failed.id, nextTools: [failed.toolName], automatic: true,
      instruction: '这次输入在本地校验时被拒绝，未写入文档。' + receipt(failed).error +
        ' 请一次修正所有同类参数并提交不同的有效输入，保留已完成的部件。写入后只读复核，不得重复执行已完成的操作。' };
  }
  if (confirmedScriptFailure(failed) || recoveryTarget(turn, failed)) {
    const step = recovery(turn, calls, index);
    if (recoveryTarget(turn, failed) && step?.nextTools?.includes(failed.toolName)) {
      return { failedCallId: failed.id, nextTools: step.nextTools, automatic: true,
        instruction: step.reason + ' 根据具体错误选择后续方法，可先查询实际接口、检查文档、内存试算或直接修正。保留已完成的工作，避免原样重放，核对修改后的结果。' };
    }
    if (!step?.nextTools?.includes(failed.toolName)) return;
    const guidance = confirmedBooleanFailure(failed) || verifiedEmptyDraftFailure(failed)
      ? '若涉及切除，检查两实体边界是否相交。若切削体完全在内部，可先开入口再挖腔，或换用其他构造方法。盲切需保留设计深度以外的材料。'
      : '结合报错位置与当前几何确定可验证的修正。若仍缺少条件，请说明具体阻碍。';
    return { failedCallId: failed.id, nextTools: [failed.toolName], instruction: step.reason +
      ' 已回读同一文档。' + guidance + '若几何运算返回空集或无效结果，先在内存中核对输入、容差与拓扑，根据实测结果改用合适的构造方法。' +
      '禁止原样重放或仅改名重试。保留已通过的部件，验证修正后的几何再写入，随后只读复核。' };
  }
  if (!missingHeadlessObject(failed) && !conflictingPreservation(failed)) return;
  const inventory = calls.slice(index + 1).reverse().find(c => c.toolName === inspectHeadless && c.status === 'completed'
    && !receipt(c).reusedCompletedReceipt && !receipt(c).error && Array.isArray(receipt(c).objects));
  const objects = inventory && receipt(inventory).objects;
  if (!Array.isArray(objects) || !objects.length || !objects.every(o => guid(record(o).id))) return;
  const ids = objects.map(o => ({ name: record(o).name, id: record(o).id }));
  if (conflictingPreservation(failed)) return { failedCallId: failed.id, nextTools: [headless], instruction:
    'The rejected cut changed no geometry. Use the inspected inventory below. Keep the intended visible part as an independent part, construct a separate cutter, then complete the original cut. Preserve unrelated parts. ' + JSON.stringify({failed:argsOf(failed),objects:ids}) };
  return { failedCallId: failed.id, nextTools: [headless], instruction:
    '上次引用的对象不存在，模型未改变。请用刚回读的零件名称匹配主体与刀具，逐字复制对应 ID，重新提交同名操作。preserveIds 仅列需保留的其他独立零件，与消耗的 ids 互斥。当前零件：' + JSON.stringify(ids) };
}

export function dshRhinoIsGraphRecoverySolve(turn: DshRhinoTurn, call: ChatToolCall) {
  if (call.toolName !== graphSolve) return false;
  const calls = currentCalls(turn);
  const prior = calls.slice(0, calls.findIndex(item => item.id === call.id));
  const failed = prior.findIndex(structuredSolveFailure);
  return failed >= 0 && !prior.slice(failed + 1).some(item => item.toolName === graphSolve && !guardReceipt(item))
    && recovery(turn, prior, failed, call)?.reason === '';
}

// An audit may clear a graph's outstanding verification. It cannot clear a failed or ambiguous dispatch.
function writeBlocker(turn: DshRhinoTurn, calls: ChatToolCall[], candidate?: ChatToolCall): string {
  for (const [index, call] of calls.entries()) {
    const name = call.toolName, r = receipt(call);
    const issue = inspectionIssue(call);
    if (issue) return issue;
    if (!isRhino(name) || readOnly(turn, name) || name === internalReview || guardReceipt(call)) continue;
    if (inconsistentScriptResult(turn, call)) return uncertain(call);
    const post = rhinoPostprocessFailure(calls, call);
    if (post) return post.summary;
    const attempt = recovery(turn, calls, index, candidate);
    if (attempt) {
      if (attempt.reason) return attempt.reason;
      continue;
    }
    const target = correctionTool(call);
    if (target) {
      if (name === headless && r.kind === RHINO_HEADLESS_GEOMETRY_REJECTION && r.reason === 'would_empty_workspace'
        && argsOf(call).operation === 'remove') {
        const ids = argsOf(call).ids;
        const latest = calls.slice(index + 1).reverse().find(c => c.toolName === headless && structuralProof(turn, c));
        const objects = latest && receipt(latest).objects;
        const removed = new Set(Array.isArray(ids) ? ids.filter(guid).map(id => id.toLowerCase()) : []);
        if (Array.isArray(ids) && removed.size > 0 && removed.size === ids.length && Array.isArray(objects) && objects.length && objects.every(obj => {
          const id = record(obj).id;
          return guid(id) && !removed.has(id.toLowerCase());
        })) continue;
        if (candidate?.toolName === headless && (latest || !isUnchangedRhinoFailureReplay(call, name, argsOf(candidate)))) continue;
        return String(r.error);
      }
      const later = calls.slice(index + 1);
      if (preparesSeparateCutter(call, later, candidate)) continue;
      // A dispatched retry can fail while saving a changed model. Defer to its
      // own write blocker without treating the retry as a successful correction.
      if (r.dispatched === false && target === name && later.some(c => {
        if (c.toolName !== target || c.status !== 'error') return false;
        const retry = receipt(c);
        return retry.dispatched !== false && !retry.reusedCompletedReceipt && isRhinoUnconfirmedWriteFailure(c);
      })) continue;
      const corrected = later.some(c => c.status === 'completed' && !receipt(c).reusedCompletedReceipt && matchesCorrection(call, c));
      if (corrected) continue;
      if (candidate && matchesCorrection(call, candidate)) {
        if (isLocalRhinoScriptRejection(call, r)) {
          if (calls.some(c => c.toolName === name && isLocalRhinoScriptRejection(c, receipt(c))
            && !matchesCorrection(c, candidate))) return '不能重放预检未通过的脚本。请修正后再执行。';
          continue;
        }
        if (name === SAFE_PROFILE_TOOL) {
          try { assertGeometryCorrection(argsOf(candidate), [call]); }
          catch (error) { return String(error); }
        }
        continue;
      }
      if (r.reason === 'removal_not_authorized') return String(r.error);
      if (differenceWithoutResult(call)) {
        if (candidate) return '这次差集没有写入。请调整主体与刀具的相交范围，并保留原有去料检查点和受保护的部件。';
        return '这次切除没有完成，工作件保留了切除前的形状。' +
          (String(r.error).startsWith('差集未返回实体。') ? String(r.error).slice('差集未返回实体。'.length) : '仍需核对主体与刀具的相交范围。');
      }
      return `${name} 尚未修正。具体原因：${r.error || geometryFailureSummary(r) || name}`;
    }
    const content = typeof r.content === 'string' ? parse(r.content) : {};
    if (call.status !== 'completed' || !Object.keys(r).length || r.error || r.isError || r.cancelled || r.reusedCompletedReceipt
      || content.error || content.isError || content.solved === false
      || isRhinoUnconfirmedWriteFailure(call)) return failedWriteSummary(turn, call, calls.slice(index + 1));
    if (structuralProof(turn, call)) continue;
    if (verifiedGeometryQuery(call)) continue;
    const geometry = record(r.geometryVerification);
    if (script(name) && !isRhinoDocumentWriteRequest(turn.userText) && !hasExplicitRhinoGeometryMutation(name, argsOf(call))
      && geometry.version === 1 && geometry.structuralOnly === true && geometry.status === 'no_geometry_change'
      && geometry.documentChanged === false && !geometry.writeFailed) continue;
    // A completed host script may have no geometry report. Zooming the bound view can still
    // help inspect that result; never use this exception for a save, another script or a failed write.
    if (candidate && isBoundZoom(candidate) && script(name) && r.source === 'rhino' && positive(r.documentId)
      && typeof r.content === 'string' && r.content.trim() && r.geometryVerification === undefined) continue;
    if (r.geometryVerification !== undefined || hasExplicitRhinoGeometryMutation(name, argsOf(call))) return incomplete(call);
    if (call.toolName === SAFE_PROFILE_TOOL && argsOf(call).mode === 'validate' && r.status === 'validated' && r.stage === 'preflight'
      && r.documentChanged === false && r.valid === true && r.solid === true) continue;
    if (isRhinoViewportObservationTool(name) && positive(r.viewportImageCount)) continue;
    if (r.source === 'rhino' && typeof r.content === 'string' && (stagedGraph(call) || record(r.ghVerification).grasshopperCodeChanged === true)) continue;
    return incomplete(call);
  }
  return '';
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
  if (isExplicitGhComponentsRequest(turn.userText) && script(name)) return deny('用户要求使用原生 Grasshopper 组件。');
  const prior = all.slice(0, index);
  const inspection = prior.map(inspectionIssue).find(Boolean);
  if (inspection) return deny(inspection);
  if (readOnly(turn, name)) {
    const tool = getRhinoNativeTool(name, turn.conversationId);
    const capture = officialReadViewport(turn, name) && viewportCorrection(turn, prior);
    if (capture && (!capture.retry || capture.failures.some(c => isUnchangedRhinoFailureReplay(c, name, argsOf(call))))) {
      return deny('视口未取得新图像。请保留已写入的模型，不重复原取景参数或重新建模。');
    }
    const last = [...prior].reverse().find(c => c.toolName === name && !guardReceipt(c));
    if (tool && last && correctionTool(last) && isUnchangedRhinoFailureReplay(last, name, argsOf(call))) {
      return deny(`只读查询未执行。具体原因：${receipt(last).error || name}`);
    }
    return allowed;
  }
  if (isRhino(name) && awaitingOfficialReview(turn, prior)) {
    const denial = deny('本次只补做只读的参考图验收。请先取得当前模型视口图像并单独提交评审，不要再次写入。');
    return { ...denial, receipt: { ...denial.receipt, expectedFollowThroughStep: DSH_RHINO_VISUAL_REVIEW_TOOL } };
  }
  if (isRhino(name) && reviewExistingOnly(turn)) {
    if (!turn.referenceReview && officialDraftScript(name) && officialReadViewport(turn, officialViewport)) {
      const denial = deny(readOnlyReview);
      return { ...denial, receipt: { ...denial.receipt, waitingForVisualReview: turn.resumedRevisionId, nextTools: [officialViewport] } };
    }
    return deny('本轮仅复核原稿，不执行几何修改。');
  }
  if (isRhino(name) && keepsRhinoGeometryUnchanged(turn.userText) && (turn.resumedRevisionId || requestsOnlyRhinoReview(turn.userText))) {
    return deny('本轮仅复评或导出，未执行几何修改。');
  }
  if (all.slice(index + 1).some(c => isRhino(c.toolName) && !readOnly(turn, c.toolName) && c.status !== 'pending')) return deny('同批写入的执行顺序无法确认。');
  const why = writeBlocker(turn, prior, call);
  if (why && officialDraftScript(name)) {
    const failed = [...prior].reverse().find(c => recoveryTarget(turn, c));
    if (failed) {
      const step = recovery(turn, prior, prior.indexOf(failed), call);
      if (step?.reason === why && step.nextTools?.includes(draftContext)) {
        const denial = deny(why);
        return { ...denial, receipt: { ...denial.receipt, awaitingDraftReadFor: failed.id } };
      }
    }
  }
  if (why) return deny(why);
  if (isRhino(name)) {
    const solve = getRhinoNativeWorkflowPhase(name) === 'solve';
    const duplicate = prior.some((c,i) => c.status === 'completed' && isUnchangedRhinoFailureReplay(c, name, argsOf(call))
      && !(solve && prior.slice(i + 1).some(edit => edit.status === 'completed' && stagedGraph(edit)
        && edit.toolName.slice(0,16) === name.slice(0,16) && ['build','connect'].includes(getRhinoNativeWorkflowPhase(edit.toolName)))));
    if (duplicate && !dshRhinoIsGraphRecoverySolve(turn, call)) {
      return deny('没有取得新的有效几何修改。本回合已执行相同写入，已保留原回执。');
    }
  }
  const graphState = gh2CompletionState(prior, n => stagedName(turn,n));
  if (graphState && !gh2AuditPassed(prior,turn) && !(name.startsWith('rhino_native_g2_') && stagedGraph(call))) {
    return deny('GH2 尚未通过最终输出验收。' + gh2Issues(graphState.report));
  }
  const lastAudit = [...prior].reverse().find(c => c.toolName === GH2_VERIFY_MODEL_TOOL);
  if (name === GH2_REPAIR_OUTPUTS_TOOL && (!lastAudit || gh2AuditPassed(prior.slice(0,prior.indexOf(lastAudit)+1),turn))) {
    return deny('没有当前 GH2 输出转换故障的验收回执。');
  }
  if (lastAudit && !gh2AuditPassed(prior.slice(0, prior.indexOf(lastAudit) + 1), turn)) {
    const report = record(receipt(lastAudit).gh2Verification), args = argsOf(call);
    const repair = name === GH2_REPAIR_OUTPUTS_TOOL && lastAudit.status === 'completed' && !receipt(lastAudit).reusedCompletedReceipt
      && report.version === 1 && report.graphChanged === false && report.status === 'needs_attention'
      && guid(report.documentId) && args.expectedDocumentId === report.documentId
      && sameIds(args.componentIds, argsOf(lastAudit).componentIds) && sameIds(args.geometryOutputIds, argsOf(lastAudit).geometryOutputIds)
      && Array.isArray(report.issues) && report.issues.some(i => record(i).code === 'python_output_not_marshaled');
    const after = prior.slice(prior.indexOf(lastAudit)+1).filter(c => !readOnly(turn, c.toolName) && !guardReceipt(c));
    if (!(repair && !after.length) && !(name === 'rhino_native_g2_solve_canvas' && after.length === 1 && after[0].toolName === GH2_REPAIR_OUTPUTS_TOOL && after[0].status === 'completed')) {
      return deny('GH2 输出尚待验证。' + gh2Issues(report));
    }
  }
  if (contextualReview(turn)) {
    const graphVerified = graphState && gh2AuditPassed(prior,turn);
    const revision = [...prior].reverse().find(c => structuralProof(turn,c) || (graphVerified && c.id === graphState.latestWriteId));
    if (revision || turn.resumedRevisionId) {
      // An isolated initial assembly can span multiple verified headless writes.
      // Live documents and changes after the first visual verdict retain revision-by-revision review.
      const repairingCut = name === headless && prior.some((failed,index) => conflictingPreservation(failed)
        && !prior.slice(index+1).some(item => item.status === 'completed' && matchesCorrection(failed,item))
        && (matchesCorrection(failed,call) || preparesSeparateCutter(failed,prior.slice(index+1),call)));
      if (repairingCut) return allowed;
      const assemblingHeadless = name === headless && revision?.toolName === headless && !turn.resumedRevisionId
        && !prior.some(call => call.toolName === internalReview && call.status === 'completed');
      if (assemblingHeadless || (revision && assemblingOfficialDraft(turn, prior, revision, name))) return allowed;
      const review = reviewAfter(turn, prior, revision);
      const tool = getRhinoNativeTool(name, turn.conversationId);
      // A reopened draft already has a host-bound revision. Its missing
      // preliminary review must not prevent editing it. Final review still
      // requires a fresh image of the new geometry.
      if (!review && !revision && turn.resumedRevisionId && officialDraftScript(name) && canRefineOfficialDraft(turn)
        && !prior.some(c => c.toolName === internalReview || c.toolName === DSH_RHINO_VISUAL_REVIEW_TOOL)
        && prior.some(c => {
          if (c.toolName !== draftContext || !boundRead(turn, c, turn.officialDocumentId)) return false;
          const r = receipt(c), target = record(r.officialTarget);
          return r.officialMcp === true && target.owned === true && target.documentId === turn.officialDocumentId
            && sameOfficialRhinoTarget(target, target) && !r.cancelled && !r.outcomeUnknown && !r.resultOmitted;
        })) return allowed;
      const { exhausted } = getRhinoVisualFidelityAssessmentState(prior);
      if (review?.status === 'needs_improvement' && exhausted) {
        return deny(rhinoQualityIncompleteMessage(review, RHINO_REFINEMENT_LIMIT_REASON));
      }
      if (revision && officialDraftScript(name) && tool?.targetMode === 'draft' && (!review || review.status === 'complete')) {
        const denial = deny(review ? reviewedScriptSkipped : needsReview);
        return { ...denial, receipt: { ...denial.receipt, reviewGuardRevision: revision.id } };
      }
      if (name !== headless) return review?.status === 'needs_improvement' && tool && isRhinoVisualRefinementTool(tool)
        ? allowed : deny(needsReview);
      if (!review) {
        const denial = deny(needsReview);
        return { ...denial, receipt: { ...denial.receipt, waitingForVisualReview: revision?.id ?? turn.resumedRevisionId } };
      }
      if (review.status !== 'needs_improvement' || !tool || !isRhinoVisualRefinementTool(tool)) return deny('当前外观评审未授权这项几何修改。');
    }
  }
  return allowed;
}

function stagedName(turn: DshRhinoTurn, name: string) {
  return isRhino(name) && name !== internalReview && !readOnly(turn, name);
}

/** Permit an ordinary question without relaxing any write, review or export checks. */
export function isRhinoClarification(turn: DshRhinoTurn, answer: string) {
  if (turn.resumedRevisionId || !/[?？]|请(?:先)?(?:确认|选择|补充|提供)|\bplease (?:clarify|confirm|specify)\b/i.test(answer)) return false;
  if (/已(?:经)?.{0,8}(?:建好|做好|生成|完成|建模|创建|保存|导出|交付)|\b(?:built|completed|exported|saved|ready)\b/i.test(answer)) return false;
  return currentCalls(turn).every(c => c.status === 'completed' && !guardReceipt(c)
    && (readOnly(turn, c.toolName) || verifiedGeometryQuery(c)
      || ['search_tools', 'web_search', 'read_chat_attachment'].includes(c.toolName)));
}

/** Optional provider feedback. The original output/error remains authoritative and must also be returned. */
export function getDshRhinoReceiptAdvice(turn: DshRhinoTurn, call: ChatToolCall) {
  const prior = currentCalls(turn);
  if (!prior.some(c => c.id === call.id && c.toolName === call.toolName && c.status === call.status) || !isRhino(call.toolName)) return;
  const r = receipt(call);
  const advise = (instruction:string, names:string[]) => ({
    instruction, nextTools:names.filter(name => name === DSH_RHINO_VISUAL_REVIEW_TOOL ? turn.hasReferenceImage
      : isRhinoReadTool(name) || !!getRhinoNativeTool(name,turn.conversationId)),
  });
  const issue = inspectionIssue(call);
  if (issue) return advise(issue, []);
  if (guardReceipt(call) && r.reviewGuardRevision) {
    if (r.error === reviewedScriptSkipped) return advise(r.error, [draftContext, draftList]);
    if (r.error === needsReview) return advise(needsReview, [officialViewport]);
  }
  if (guardReceipt(call) && r.awaitingDraftReadFor) return advise(String(r.error), [draftContext]);
  if (call.status === 'error' && officialReadViewport(turn, call.toolName)) {
    const capture = viewportCorrection(turn, prior.slice(0, prior.findIndex(c => c.id === call.id) + 1));
    if (!guardReceipt(call) && capture?.retry && turn.fullAccess !== false) {
      return advise('当前视口未返回图像。保留已写入的模型，不要重新建模。可调整取景参数、改用其他视角或检查当前文档。'
        + '保留用户指定的视角和显示模式，去掉非必要的取景范围和相机目标参数。不要指定文档、进程或保存路径，不重复原参数。'
        + '若仍失败，分别报告已核实的几何和未完成的预览。', [officialViewport]);
    }
    return advise('保留当前模型，停止重试视口。报告已核实的几何和未完成的预览。文档状态不能代替视口图像，不要重新建模。', []);
  }
  const correction = correctionTool(call);
  if (correction && isLocalRhinoScriptRejection(call, r) && prior.some(c => inconsistentScriptResult(turn, c)))
    return advise('这次输入未派发。先前的写入回执与当前文档或保存记录不一致，请先核实文档状态。', []);
  if (conflictingPreservation(call)) return advise('The operation changed no geometry. Inspect the current IDs and bounds. Keep the intended visible part outside consumed ids, create a separate cutter if needed, then complete the corrected operation under the original part name. Preserve all other parts.', [inspectHeadless, headless]);
  if (missingHeadlessObject(call)) return advise('该操作没有写入。先读取当前工作件清单，再逐字复制同名零件的完整 ID 修正操作。', [inspectHeadless]);
  if (correction === headless && r.reason === 'removal_not_authorized') return advise(String(r.instruction), [inspectHeadless, headless]);
  if (correction === headless && r.reason === 'would_empty_workspace') return advise(String(r.instruction), [headless, 'rhino_native_headless_inspect']);
  if (call.toolName === headless && call.status === 'completed' && r.committed === true) {
    const unresolvedCut = prior.find((failed,index) => conflictingPreservation(failed)
      && !prior.slice(index+1).some(item => item.status === 'completed' && matchesCorrection(failed,item)));
    if (unresolvedCut) return advise('The separate cutter is ready. Complete the corrected original operation before requesting another visual review. Original operation: ' + JSON.stringify(argsOf(unresolvedCut)), [headless]);
  }
  if (correction) return advise(`Read the rejection, decide how to adapt the approach and preserve completed work. ${r.error || geometryFailureSummary(r)}`, [correction]);
  if (call.status === 'error' || r.isError || isRhinoUnconfirmedWriteFailure(call)) {
    if (readOnly(turn,call.toolName)) return advise('Report the failed read and its diagnostic; it supplies no evidence of completion.',[]);
    if (!isRhinoUnconfirmedWriteFailure(call)) {
      const partial = partialRecovery(turn, prior, prior.findIndex(c => c.id === call.id));
      if (partial?.nextTools) return advise(partial.instruction ?? partial.reason, partial.nextTools);
      const gh = structuredSolveFailure(call);
      if (gh) return advise(buildGhSolveRecoveryInstruction(gh), [graphRead]);
      if (recoveryTarget(turn, call)) {
        const step = recovery(turn, prior, prior.findIndex(c => c.id === call.id));
        if (step?.nextTools && !step.terminal) return advise(scriptFailureSummary(call)
          + ' 根据错误自行选择查询、试算或换方法继续，保留已有工作。不要原样重放。', [...step.nextTools, ...inspectionOptions(turn, call)]);
      }
      if (confirmedScriptFailure(call)) return advise(buildRhinoNativeFailureDiagnosisInstruction(call), inspectionOptions(turn, call));
    }
    return advise(`${failedWriteSummary(turn, call, [])} ${r.error || ''}`, inspectionOptions(turn, call));
  }
  if (call.status !== 'completed' || r.reusedCompletedReceipt) return;
  if (call.toolName === draftScript && r.officialMcp === true && r.documentId === turn.officialDocumentId && verifiedGeometryQuery(call)) {
    if (argsOf(call).geometry && typeof r.content === 'string' && r.content.includes('DRAWER_GEOMETRY_REJECTED_V1')) {
      return advise('新几何在写入前未通过检查，快照确认几何没有变化。查看返回的具体错误，调整失败的截面、尺寸或布尔操作后再建，保留已完成的零件。', [draftScript]);
    }
    if (argsOf(call).inspectMethods) return advise('只读接口查询已完成。请根据可用签名继续原任务，避免重新调用不可用的方法。', [draftScript]);
  }
  const gh = structuredSolveFailure(call);
  if (gh && !isRhinoUnconfirmedWriteFailure(call)) return advise(buildGhSolveRecoveryInstruction(gh), [graphRead]);
  const index = prior.findIndex(item => item.id === call.id);
  const outstanding = prior.slice(0, index).map((_, i) => recovery(turn, prior, i)).find(state => state?.reason && !state.terminal);
  const repair = pendingRhinoModelRepair({ ...turn, calls: prior.slice(0, index + 1) });
  if (repair) return advise(repair.instruction, repair.nextTools);
  if (outstanding) return advise(outstanding.reason, outstanding.nextTools ?? []);
  if (call.toolName === officialViewport || structuralProof(turn, call)) {
    const through = prior.slice(0, index + 1);
    const proof = reviewRevision(turn, through);
    if (proof) {
      const missing = missingOfficialViews(turn, through, proof.write);
      if (missing.length) {
        const assembling = proof.write && !awaitingOfficialReview(turn, through)
          && assemblingOfficialDraft(turn, through, proof.write, proof.write.toolName);
        return advise((assembling ? '若初稿仍缺部件，可继续分步构建。齐备后再取景。' : '') + requestMissingViews(turn, missing),
          assembling && proof.write ? [officialViewport, proof.write.toolName] : [officialViewport]);
      }
    }
  }
  if (turn.hasReferenceImage && (call.toolName === inspectHeadless || isRhinoViewportObservationTool(call.toolName))) {
    const throughCall = prior.slice(0, index + 1);
    const blocker = writeBlocker(turn, throughCall);
    if (blocker) return advise(blocker, []);
    const proof = reviewRevision(turn, throughCall);
    if (!proof) {
      const next = missingReviewRevision(turn);
      return advise(next.error, next.nextTools);
    }
    if (throughCall.slice(proof.write ? throughCall.indexOf(proof.write) + 1 : 0).some(c => c.toolName === internalReview)) {
      return advise('当前版本已有外观评审，请沿用该结论。获准的定向修改提交后，获取新版本的视口再评审。', []);
    }
    if (call.toolName === inspectHeadless || !freshView(call, reviewDocument(turn, proof.write))) {
      return advise('已绑定当前版本。获取该工作件的新视口图像后，对照本轮原参考图验收。', viewportTools(turn));
    }
    if (proof.write && !awaitingOfficialReview(turn, throughCall) && assemblingOfficialDraft(turn, throughCall, proof.write, proof.write.toolName)) {
      return advise('对照参考图检查当前视口。若初稿仍缺部件，可继续分步构建并重新取景。初稿齐备时请在下一步单独调用 rhino_assess_reference_view。',
        [DSH_RHINO_VISUAL_REVIEW_TOOL, proof.write.toolName, ...viewportTools(turn)]);
    }
    return advise('Compare the newly captured viewport with the original references. Submit rhino_assess_reference_view as the only call in the next response. ' + RHINO_PART_ASSEMBLY_REVIEW_INSTRUCTION, [DSH_RHINO_VISUAL_REVIEW_TOOL]);
  }
  if (call.toolName === GH2_VERIFY_MODEL_TOOL && !gh2OutputsMatch(call)) {
    const report = record(r.gh2Verification);
    return advise(gh2Issues(report) + '。使用诊断文档及输出 ID；修正后重新求解并验收。',
      [Array.isArray(report.issues) && report.issues.some(issue => record(issue).code === 'python_output_not_marshaled')
        ? GH2_REPAIR_OUTPUTS_TOOL : 'rhino_native_g2_get_canvas_graph']);
  }
  if (call.toolName === GH2_REPAIR_OUTPUTS_TOOL) return advise('重新求解当前 GH2 图，然后重新检查最终输出。',['rhino_native_g2_solve_canvas',GH2_VERIFY_MODEL_TOOL]);
  if (stagedGraph(call) && call.toolName.startsWith('rhino_native_g2_')) return advise('在结束前读取当前文档和输出端口，验收最终几何及预览。',[GH2_VERIFY_MODEL_TOOL]);
  if (turn.hasReferenceImage && structuralProof(turn,call)) {
    if (call.toolName === headless && !turn.resumedRevisionId && !prior.some(previous => previous.toolName === internalReview && previous.status === 'completed')) {
      return advise('The current write passed structural validation. Continue adding any remaining requested parts. Once all requested components are present, capture a fresh viewport for assembly review.', [headless, 'rhino_review_viewport']);
    }
    if (assemblingOfficialDraft(turn, prior, call, call.toolName)) {
      return advise('本次几何检查已通过。可继续分步构建尚缺的部件，也可先查看视口。组装完成后请获取最新视口并对照原图验收。', [call.toolName, ...viewportTools(turn)]);
    }
    return advise(needsReview, viewportTools(turn));
  }
}

function requestsOnlyRhinoReview(text: string) {
  const request = rhinoUserRequest(text);
  const negatedAction = /(?:不需要|不用|不要|无需|不必|不|勿|别|\b(?:do not|don't|no)\s+)\s*再?(?:改动|修改|写入?|编辑|导出|另存|保存|change|modify|edit|write|export|save)/gi;
  const reviewAction = /复查|复评|复核|核对|对照|比对|对比|检查|\b(?:review|reassess|compare|inspect|check)\b/gi;
  const reviewOpening = /^(?:(?:请|帮我|本轮|这次|只需?|仅需?)\s*)*(?:复查|复评|复核|核对|检查)|^(?:please\s+)?(?:(?:just|only)\s+)?(?:review|inspect|reassess)\b/i;
  // A follow-up question can share the preceding reporting verb, as in “说明哪些相符，哪些看得到差异”.
  const asksForFindings = /^\s*(?:哪[里些处]|哪几[处个项]|是否|有无|有没有|有何|有什么|有多少).*(?:差异|区别|差别|不同|相符|吻合|一致|匹配|相同|偏差)[？?呢吗\s]*$/;
  if (!reviewOpening.test(request) && !requestsRhinoReferenceInspection(request.replace(negatedAction, ''))) return false;

  // Check additional actions separately: a leading inspection or negation must not hide an owed edit or export.
  const clauses = request.split(/[，,。；;\n]|并且?|然后|接着|之后|(?<=复核|检查|复评|核对)后|但|\b(?:and|then|but)\b/i);
  return clauses.every(clause => {
    if (!clause.trim()) return true;
    const affirmative = clause.replace(negatedAction, '');
    const remaining = affirmative.replace(reviewAction, '');
    if (remaining === clause && !asksForFindings.test(clause) && !/指出|列出|报告|说明|\b(?:report|list|describe)\b/i.test(clause)
      && !/^\s*(?:请)?(?:用|使用)\s*(?:本机|本地)?\s*(?:Rhino\s*[89]?|犀牛)\s*$/i.test(clause)) return false;
    return !isRhinoDocumentWriteRequest('Rhino ' + remaining) && !requiresRhinoContinuationWrite(remaining)
      && !/导出|另存|保存|写入|补齐|补孔|开孔|扩孔|改为|改成|\b(?:write|export|save)\b/i.test(remaining);
  });
}

function specifiesViewport(text: string) {
  return /透视|俯视|鸟瞰|仰视|正视|侧视|前视|后视|背视|[左右顶底]视|轴测|正交|[三多]视图|指定视角|当前视口|\b(?:perspective|orthographic|isometric|axonometric|(?:front|side|left|right|back|top|bottom|multiple|three)[ -]views?|current viewport)\b/i.test(rhinoUserRequest(text));
}

function requiresViewport(turn: DshRhinoTurn) {
  if (contextualReview(turn) || requestsRhinoReferenceInspection(turn.userText) || hasRhinoVisualDeliverable(turn.userText)) return true;
  const request = rhinoUserRequest(turn.userText).replace(/(?:不用|无需|不要|不需要|不必|别|不做)\s*(?:提供|生成|给我)?\s*(?:预览图?|截图|截屏)|\b(?:no|without)\s+(?:a\s+)?(?:preview|screenshot)\b/gi, '');
  return specifiesViewport(request) || /视口|视图|预览|截[图屏]|快照|看(?:一?下|看).{0,8}(?:效果|外观)|给我看|让我看|外观.{0,6}(?:检查|验收|复核)|(?:检查|验收|复核).{0,6}(?:外观|轮廓)|\b(?:preview|screenshot|screen capture|snapshot|viewport|visual inspection|show me|views?)\b/i.test(request);
}

// An optional picture may never stand in for a native write, a saved draft,
// or a requested visual review. A real, later image can clear the failed read.
function assessOfficialViewport(turn: DshRhinoTurn, calls: ChatToolCall[], writes: ChatToolCall[]) {
  const failures = calls.filter(c => c.toolName === officialViewport && c.status !== 'completed');
  if (!failures.length || !officialReadViewport(turn, officialViewport)) return;
  const write = writes[writes.length - 1];
  const r = write ? receipt(write) : {};
  const target = record(r.officialTarget);
  const required = requiresViewport(turn);
  const fresh = calls.slice(calls.indexOf(write) + 1).filter(c => {
    if (c.toolName !== officialViewport || !freshView(c, turn.officialDocumentId)) return false;
    const view = receipt(c);
    return view.officialMcp === true && !view.resultOmitted && !view.outcomeUnknown
      && record(view.officialTarget).documentId === turn.officialDocumentId
      && sameOfficialRhinoTarget(view.officialTarget, write ? target : view.officialTarget);
  });
  // A reference requires a fresh assessment below, not the AI's initial choice of camera.
  const fixedView = specifiesViewport(turn.userText);
  const requested = requestedRhinoViews(turn.userText);
  const pending = failures.filter(failed => !fresh.some(image => {
    if (calls.indexOf(image) <= calls.indexOf(failed)) return false;
    const original = argsOf(failed).view;
    if (!fixedView || !original) return true;
    const before = capturedRhinoView(original, undefined);
    if (!before) return argsOf(image).view === original;
    const after = capturedRhinoView(argsOf(image).view, receipt(image).content);
    return after === before || (requested.includes('side') && !requested.includes(before)
      && (before === 'left' || before === 'right') && (after === 'left' || after === 'right'));
  }));
  const ids = failures.map(c => c.id);
  const failed = pending[0] || failures[0];
  const detail = String(receipt(failed).error || failed.status)
    .replace(/^(?:(?:RhinoNativeMcpToolError|Error):\s*)?RHINO_VIEWPORT_RETRY_EXHAUSTED:?\s*/, '').trim();
  const warning = '未取得 Rhino 视口预览，外观尚未核验。';
  if (!failures.every(ordinaryCaptureError)) return { reason: warning + detail };
  if (!pending.length) return { nonBlockingViewportIds: ids };

  const mode = getRhinoNativeTool(officialViewport, turn.conversationId)?.targetMode;
  const geometry = record(r.geometryVerification);
  const count = geometry.afterObjectCount;
  if (!write || !script(write.toolName) || !structuralProof(turn, write) || r.officialMcp !== true || r.source !== 'rhino'
    || r.cancelled || r.outcomeUnknown || r.resultOmitted || r.inspectionFailed || r.writeBlocked || r.documentId !== turn.officialDocumentId
    || !positive(count) || !sameOfficialRhinoTarget(target, target) || target.documentId !== turn.officialDocumentId
    || calls.indexOf(write) >= calls.indexOf(failed) || !mode || target.owned !== (mode === 'draft')) {
    return { reason: warning + detail };
  }
  const progress = 'Rhino 模型几何已写入并通过结构检查，文档中共 ' + count + ' 个对象。';
  for (const later of calls.slice(calls.indexOf(write) + 1)) {
    const next = receipt(later);
    if (next.officialMcp === true && (!sameOfficialRhinoTarget(target, next.officialTarget) || next.documentId !== r.documentId)) {
      return { reason: '后续回执与建模时的 Rhino 文档不一致，无法核实原模型。' + warning };
    }
  }
  if (mode === 'draft') {
    const cp = record(r.checkpoint);
    if (!hasOfficialRhinoBuild([write]) || cp.mode !== 'draft' || cp.checkpointFailed || cp.error || cp.resultOmitted || cp.reusedCompletedReceipt
      || !sameOfficialRhinoTarget(target, cp.target) || typeof r.operationId !== 'string' || !r.operationId
      || cp.operationId !== r.operationId + ':checkpoint' || record(cp.readback).objectCount !== count) {
      return { reason: progress + '草稿保存结果尚未核实。' + warning };
    }
  }
  const summary = progress + (mode === 'draft' ? '已重读并核对草稿。' : '') + warning;
  if (required || !isRhinoDocumentWriteRequest(turn.userText) || keepsRhinoGeometryUnchanged(turn.userText)
    || calls.some(c => c.toolName === officialViewport && c.status === 'completed' && calls.indexOf(c) > calls.indexOf(failed)
      && !fresh.includes(c))) return { reason: summary + detail };
  return { nonBlockingViewportIds: ids, reviewSummary: summary };
}

/** Only host-side receipts count. No model text, observations from older turns, retries or tool dispatch. */
export function assessDshRhinoFinal(turn: DshRhinoTurn): {
  applies: boolean; canClaimCompleted: boolean; reason: string; reviewSummary?: string; nonBlockingViewportIds?: string[];
  /** The requested review is done. File delivery still needs separate verification. */
  reviewedExistingDraft?: boolean;
} {
  const turnCalls = currentCalls(turn);
  const calls = turnCalls.filter(c => isRhino(c.toolName) || guardReceipt(c));
  const writes = calls.filter(c => stagedName(turn,c.toolName) && !guardReceipt(c) && !verifiedGeometryQuery(c));
  const result = (reason: string, applies = true) => ({ applies, canClaimCompleted: !reason, reason });
  if (!calls.length && !turn.resumedRevisionId) return isRhinoDocumentWriteRequest(turn.userText) ? result('尚无本回合已确认的 Rhino 写入回执。') : result('', false);
  const why = writeBlocker(turn, calls);
  if (why) return result(why);
  const lastBuild = writes.slice().reverse().find(c => c.toolName === headless && c.status === 'completed' && receipt(c).committed === true);
  const committed = lastBuild && receipt(lastBuild);
  if (committed?.operation === 'remove' && Array.isArray(committed.objects) && !committed.objects.length
    && !headlessDeliveryIntent(turn.userText).allowEmptyResult) return result('最后一次删除已清空当前后台工作区，尚无可交付的模型。');
  for (const [index, denied] of calls.entries()) {
    if (!guardReceipt(denied)) continue;
    if (isSupersededRhinoReviewRejection(turn, denied)) continue;
    if (resolvedDraftInspectionGuard(turn, calls, index)) continue;
    if (denied.toolName === draftScript && calls.slice(0,index).some((c,i) =>
      receipt(c).partialWriteEvidence && partialRecovery(turn, calls, i)?.resolved
      && calls.slice(index + 1).some(next => receipt(next).repairOf === c.id || receipt(next).emptyRetryOf === c.id))) continue;
    const revision = receipt(denied).reviewAvailabilityRecheck;
    if (revision && calls.slice(index+1).some(c => c.toolName === internalReview && c.status === 'completed'
      && receipt(c).reviewedWriteId === revision)) continue;
    // A rejected replay of a known zero-write error can be followed by a genuinely different correction.
    const failed = calls.slice(0,index).reverse().find(c => correctionTool(c) && c.toolName === denied.toolName
      && (isUnchangedRhinoFailureReplay(c,denied.toolName,argsOf(denied))
        || (differenceWithoutResult(c) && argsOf(denied).operation === 'difference' && argsOf(c).name === argsOf(denied).name
          && !changesDifferenceGeometry(argsOf(c), argsOf(denied)))));
    if (!failed || !calls.slice(index+1).some(c => c.status === 'completed' && !receipt(c).reusedCompletedReceipt && matchesCorrection(failed,c))) {
      return result(String(receipt(denied).error));
    }
  }
  const viewport = assessOfficialViewport(turn, calls, writes);
  const failedRead = calls.find((c,i) => !(viewport && c.toolName === officialViewport)
    && readOnly(turn,c.toolName) && c.status !== 'completed' && !isSupersededRhinoReviewRejection(turn,c)
    && !calls.slice(i+1).some(n => n.status === 'completed' && n.toolName === c.toolName && !receipt(n).reusedCompletedReceipt));
  if (failedRead) return result(`${failedRead.toolName} 未完成。具体原因：${receipt(failedRead).error || failedRead.status}`);
  if (viewport?.reason) return result(viewport.reason);
  const accepted = (applies = true) => ({ ...viewport, ...result('', applies) });
  if (committed?.operation === 'remove' && Array.isArray(committed.objects) && !committed.objects.length) return result('');
  if (!writes.length && !turn.resumedRevisionId) {
    // A read-only audit may observe a failed existing model, even when this turn made no changes.
    const audit = [...calls].reverse().find(c => c.toolName === GH2_VERIFY_MODEL_TOOL || c.toolName === VERIFY_GH_TOOL);
    if (audit) {
      const report = record(receipt(audit)[audit.toolName === GH2_VERIFY_MODEL_TOOL ? 'gh2Verification' : 'ghVerification']);
      if (!(audit.toolName === GH2_VERIFY_MODEL_TOOL ? gh2OutputsMatch(audit) : gh1OutputsMatch(audit))) {
        return result('当前 Grasshopper 模型尚未通过只读验收。' + gh2Issues(report));
      }
    }
    return isRhinoDocumentWriteRequest(turn.userText) ? result('尚无本回合已确认的 Rhino 写入回执。') : accepted(false);
  }
  const evidence = calls.filter(c => !guardReceipt(c) && !correctionTool(c));
  const gh2 = gh2CompletionState(evidence, name => stagedName(turn, name));
  if (gh2 && !gh2AuditPassed(evidence, turn)) return result('GH2 尚未通过最终输出验收。' + gh2Issues(gh2.report));
  const lastG1 = [...evidence].reverse().find(c => (stagedGraph(c) && c.toolName.startsWith('rhino_native_g1_')) || record(receipt(c).ghVerification).grasshopperCodeChanged === true);
  if (lastG1) {
    const lastMutation = [...evidence].reverse().find(c => stagedName(turn,c.toolName) && !isRhinoViewportObservationTool(c.toolName))!;
    const audit = evidence.slice(evidence.indexOf(lastMutation)+1).reverse().find(c => c.toolName === VERIFY_GH_TOOL);
    const ids = collectGhPythonComponentIds(evidence);
    const graph = evidence.slice(evidence.indexOf(lastMutation) + 1).find(c =>
      boundGraphRead(turn, c, receipt(lastG1).documentId));
    const gh1State = receipt(lastG1);
    const guardedCode = ids.length > 0 || record(gh1State.ghVerification).grasshopperCodeChanged === true;
    const nativeGraphVerified = !guardedCode && lastG1.toolName === graphSolve
      && (gh1State.solved ?? parse(String(gh1State.content)).solved) === true && graph;
    const verifiedGeometry = audit && gh1OutputsMatch(audit)
      && (gh1State.documentId === undefined || gh1State.documentId === receipt(audit).documentId)
      && ids.every(id => (argsOf(audit).componentIds as unknown[]).includes(id));
    if (!nativeGraphVerified && !verifiedGeometry) return result('Grasshopper 当前图的结果尚未通过只读验证。');
  }
  const latest = [...evidence].reverse().find(c => structuralProof(turn,c) || stagedGraph(c) || record(receipt(c).ghVerification).grasshopperCodeChanged === true);
  const asIs = !!turn.resumedRevisionId && turn.hasReferenceImage && requestsRhinoAsIsDelivery(turn.userText);
  if (!latest && turn.resumedRevisionId && !asIs && requiresRhinoContinuationWrite(turn.userText)) {
    return result('已重新打开原工作件，本轮要求的几何修改尚未取得原生回执。');
  }
  if (!latest && !turn.resumedRevisionId && isRhinoDocumentWriteRequest(turn.userText)) return result('尚无本回合已确认的 Rhino 写入回执。');
  const missing = missingOfficialViews(turn, calls, latest);
  if (missing.length) return result(requestMissingViews(turn, missing));
  if (contextualReview(turn) && (latest || turn.resumedRevisionId)) {
    const assessment = reviewAfter(turn, calls, latest);
    if (assessment?.status === 'blocked') return result(rhinoQualityIncompleteMessage(assessment, '已收到当前版本的评审，仍有检查未能完成。'));
    if (asIs && assessment) {
      if (writes.length || !reviewedOriginal(turn, calls)) return result('未能核实本次评审与原草稿一致，无法确认原样交付。');
      const reviewSummary = assessment.status === 'needs_improvement'
        ? ['已按当前状态完成原草稿与参考图的对照检查，本轮未修改模型。以下差异仍需改进，外观验收未通过。', '',
          ...assessment.issues.map(issue => '- ' + issue)].join('\n')
        : '已完成原草稿与参考图的对照检查，外观验收通过。本轮未修改模型。';
      return { ...accepted(), reviewedExistingDraft: true, reviewSummary };
    }
    if (assessment?.status === 'needs_improvement') {
      if (turn.resumedRevisionId && !writes.length && assessment.issues.length && requestsOnlyRhinoReview(turn.userText)
        && turnCalls.every(c => isRhino(c.toolName) || ['search_tools', 'web_search', 'todo_write', 'finish_task'].includes(c.toolName))) {
        return { ...accepted(), reviewSummary: ['本轮仅复核了已恢复的工作件，对照参考图发现以下差异。', '',
          ...assessment.issues.map(issue => `- ${issue}`)].join('\n') };
      }
      const { exhausted } = getRhinoVisualFidelityAssessmentState(calls);
      return result(rhinoQualityIncompleteMessage(assessment, exhausted ? RHINO_REFINEMENT_LIMIT_REASON
        : '已完成参考图对照，当前版本尚未通过参考图外观验收，需要根据以上差异继续修正。'));
    }
    if (assessment?.status !== 'complete') return result(needsReview);
  }
  return accepted();
}

