import type { ChatToolCall } from '../chat/model/chatTypes';
import { rhinoDiagnosticText, rhinoOutwardMeshFailurePart } from './rhinoErrorDiagnostic';
import { rhinoExecutableScriptCode } from './rhinoScriptPreflight';

export const RHINO_FAILURE_DIAGNOSIS_MARKER = 'RHINO_NATIVE_FAILURE_DIAGNOSIS_V1:';
export const RHINO_FAILURE_VERIFIED_MARKER = 'RHINO_NATIVE_FAILURE_VERIFIED_V1:';
export const RHINO_FAILURE_CORRECTED_MARKER = 'RHINO_NATIVE_FAILURE_CORRECTED_V1:';
export const RHINO_FAILURE_INSPECTED_MARKER = 'RHINO_NATIVE_FAILURE_INSPECTED_V1:';

type RecoveryMessages = Array<{ role?: string; content?: unknown }>;
const isRecoveryMarker = (message: RecoveryMessages[number], marker: string) =>
  message.role === 'system' && String(message.content || '').startsWith(marker);

export const hasRhinoFailureDiagnosis = (messages: RecoveryMessages) =>
  messages.some(message => isRecoveryMarker(message, RHINO_FAILURE_DIAGNOSIS_MARKER));

const hasCurrentRecoveryMarker = (messages: RecoveryMessages, marker: string) => {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isRecoveryMarker(messages[index], marker)) return true;
    if (isRecoveryMarker(messages[index], RHINO_FAILURE_DIAGNOSIS_MARKER)) return false;
  }
  return false;
};

export const hasRhinoFailureInspection = (messages: RecoveryMessages) =>
  hasCurrentRecoveryMarker(messages, RHINO_FAILURE_INSPECTED_MARKER);

const receiptOf = (call: Pick<ChatToolCall, 'resultJson'>) => {
  try {
    const parsed = JSON.parse(call.resultJson || '{}');
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : { error: String(parsed) };
  } catch {
    return { error: call.resultJson || 'No structured Rhino error receipt was returned.' };
  }
};

type FailedRhinoCall = Pick<ChatToolCall, 'toolName'> & Partial<Pick<ChatToolCall, 'argumentsJson' | 'resultJson'>>;

// Correlate a native traceback with the dispatched code. Keep script text and
// arbitrary exception messages out of the description shown to the user.
export function rhinoBooleanDifferenceFailureLine(call: FailedRhinoCall): number | undefined {
  if (call.toolName !== 'rhino_native_run_python' || !call.argumentsJson) return;
  const trace = rhinoDiagnosticText(receiptOf(call));
  const frame = [...trace.matchAll(/^\s*File "<(?:drawer-user-script|python)>", line (\d+)\b/gm)].pop();
  if (!frame) return;
  let script: unknown;
  try { script = JSON.parse(call.argumentsJson).script; } catch { return; }
  if (typeof script !== 'string') return;
  const line = Number(frame[1]);
  const lines = rhinoExecutableScriptCode(call.toolName, script).split(/\r?\n/);
  const target = lines[line - 2]?.match(/^\s*([a-zA-Z_]\w*)\s*=\s*(?:\w+\.)*Brep\.CreateBooleanDifference\s*\(/)?.[1];
  const check = lines[line - 1]?.match(/^\s*if\s+not\s+(\w+)\s+or\s+len\(\s*\1\s*\)\s*!=\s*1(?:\s+or\s+not\s+\1\[0\]\.(?:IsValid|IsSolid))*\s*:\s*raise\b/);
  if (target && target === check?.[1]) return line;
}

const booleanDifferenceGuidance = 'Determine the intended cut from the request and the current geometry. Verify both operands are valid closed outward solids and their volumes overlap at document tolerance. Cap planar loft ends when a solid is required. For a through cut the cutter should cross both boundary faces. For a blind cut it must cross the entry face and end at the specified depth. Check the removed volume and preserved material on a private copy before committing. Choose another construction if these checks show that subtraction is unsuitable.';
export const isRhinoUnconfirmedWriteFailure = (call: Pick<ChatToolCall, 'resultJson'>) =>
  rhinoDiagnosticText(receiptOf(call)).split('\n').some(line => line.startsWith('RHINO_NATIVE_OUTCOME_UNCONFIRMED:'));

export const canRecoverLaterRhinoMeshFailure = (messages: RecoveryMessages, call: ChatToolCall, priorCalls: ChatToolCall[]) => {
  if (call.toolName !== 'rhino_native_run_python' || !hasRhinoFailureVerification(messages)
      || messages.filter(message => isRecoveryMarker(message, RHINO_FAILURE_DIAGNOSIS_MARKER)).length !== 1) return false;
  const receipt = receiptOf(call);
  const verification = receipt.geometryVerification as Record<string, unknown> | undefined;
  const part = rhinoOutwardMeshFailurePart(receipt);
  return Boolean(part && verification?.writeFailed === true && verification.documentWriteWasDispatched === true
    && ['passed', 'no_geometry_change', 'needs_attention'].includes(String(verification.status))
    && !priorCalls.some(previous => previous.id !== call.id && previous.status === 'error'
      && (rhinoOutwardMeshFailurePart(receiptOf(previous)) === part
        || previous.toolName === call.toolName && previous.argumentsJson === call.argumentsJson)));
};

function requiresGh2CanvasRead(call?: FailedRhinoCall) {
  if (call?.toolName.startsWith('rhino_native_g2_')) return true;
  if (call?.toolName !== 'rhino_native_run_python') return false;
  if (/\bObjectList\b.*not iterable/i.test(rhinoDiagnosticText(call.resultJson))) return true;
  try {
    const args = JSON.parse(call.argumentsJson || '{}');
    return typeof args.script === 'string' && /\b(?:Grasshopper2|drawer_gh2_labels)\b/.test(rhinoExecutableScriptCode(call.toolName, args.script));
  } catch { return false; }
}

/** Starts one evidence-first continuation; it never authorizes replay by itself. */
export const buildRhinoNativeFailureDiagnosisInstruction = (call: FailedRhinoCall) => {
  const receipt = receiptOf(call);
  const verification = receipt.geometryVerification && typeof receipt.geometryVerification === 'object'
    ? receipt.geometryVerification as Record<string, unknown>
    : undefined;
  const receiptJson = JSON.stringify(receipt).slice(0, 12_000);
  const meshPart = rhinoOutwardMeshFailurePart(receipt);
  const booleanLine = rhinoBooleanDifferenceFailureLine(call);
  const meshGuidance = meshPart ? '\nFor this mesh, inspect only the failed part and preserve the existing assembly. Construct or duplicate that part in memory. Check IsValid, IsClosed, IsManifold(), IsOriented and SolidOrientation(). A valid solid with SolidOrientation() == -1 can be flipped on its private copy. If it is 0, diagnose boundaries, non-manifold edges or inconsistent winding and repair that part’s topology while preserving intentional openings. Validate again before writing. Use DrawerGeometryStage for solid validation and inward-mesh normalization, and write only the verified missing or replacement part. Report checks for this part; never replay the assembly script.\n' : '';
  const verificationWarning = verification?.status === 'inspection_failed'
    ? 'The automatic document inspection failed. Do not issue any write or retry while the current document state cannot be verified. Attempt the required live read-only inspection; if it fails, stop with the exact failure evidence.'
    : verification?.writeFailed
      ? `The failed write was dispatched. Geometry verification status is ${String(verification.status || 'unknown')}; this does not prove there were no non-geometric side effects. Preserve any changed objects and never replay the failed operation.`
      : 'A remote write failure may have partial effects even if no geometry delta is shown. Inspect the live document before proposing a correction.';
  return `${RHINO_FAILURE_DIAGNOSIS_MARKER}
The Rhino MCP call ${call.toolName} failed. Diagnose this specific failure before deciding what to do; do NOT repeat the failed arguments or make a blind retry.

Failure receipt:
${receiptJson}

Required bounded procedure:
1. The next step must be a read-only inspection of the bound Rhino document or GH canvas, chosen to match the failed operation. Read the exact failing object/component, current IDs/types/values and any partial changes. The runtime has temporarily removed all write tools until this inspection succeeds.
2. Compare the observed state and the exact error. Identify the likely root cause, distinguish a bad API/member/type/argument from missing input, unavailable capability, timeout or partial write, and state which evidence supports that diagnosis. Do not invent an API, object ID or expected value.
3. After inspection, only if the cause is clear and a safe targeted correction is possible, perform one minimal changed correction that preserves successful work and the user's design. Never clear/recreate the model, repeat the same script/arguments, or replay an uncertain write. Keep existing object IDs and inspect the result afterward.
4. If state cannot be inspected, the error is ambiguous, a dependency/capability is missing, or the targeted correction fails, report the concrete cause, what was inspected and what remains. A further changed repair requires fresh authorization from the host recovery checks.

${verificationWarning}${meshGuidance}${booleanLine ? '\nRead the bound document object inventory. The result check after CreateBooleanDifference failed at line ' + booleanLine + '. ' + booleanDifferenceGuidance : ''}`;
};

// An explicit allowlist: discovery alone is not evidence of the live document state.
const INSPECTION_TOOLS = new Set([
  'rhino_get_context', 'rhino_list_objects', 'rhino_list_layers', 'rhino_list_parts',
  'rhino_native_get_context', 'rhino_native_get_selection', 'rhino_native_list_objects',
  'rhino_native_g1_get_canvas_graph', 'rhino_native_g2_get_canvas_graph', 'rhino_native_get_viewport_image',
  'rhino_native_snapshot_document_geometry', 'rhino_native_verify_document_geometry',
  'rhino_native_verify_gh_geometry',
]);
export const isRhinoFailureInspectionTool = (name: string, failed?: FailedRhinoCall) => {
  if (requiresGh2CanvasRead(failed)) return name === 'rhino_native_g2_get_canvas_graph';
  if (failed && rhinoBooleanDifferenceFailureLine(failed)) {
    return ['rhino_list_objects','rhino_native_list_objects','rhino_native_snapshot_document_geometry'].includes(name);
  }
  return INSPECTION_TOOLS.has(name);
};
export const isFreshRhinoFailureInspection = (call: Pick<ChatToolCall, 'toolName' | 'status' | 'resultJson'>, failed?: FailedRhinoCall) => {
  if (call.status !== 'completed' || !isRhinoFailureInspectionTool(call.toolName, failed)) return false;
  const receipt = receiptOf(call);
  if (receipt.reusedCompletedReceipt === true || receipt.error) return false;
  if (!requiresGh2CanvasRead(failed)) return true;
  if (receipt.source !== 'rhino' || !Number.isSafeInteger(receipt.documentId) || Number(receipt.documentId) <= 0 || typeof receipt.content !== 'string') return false;
  try {
    const graph = JSON.parse(receipt.content);
    return Array.isArray(graph?.objects) && Array.isArray(graph?.wires);
  } catch { return false; }
};
export const hasRhinoFailureCorrection = (messages: RecoveryMessages) =>
  hasCurrentRecoveryMarker(messages, RHINO_FAILURE_CORRECTED_MARKER);
export const selectRhinoFailureInspectionTool = (names: string[], failed?: FailedRhinoCall) => {
  const preferred = requiresGh2CanvasRead(failed) ? 'rhino_native_g2_get_canvas_graph'
    : failed?.toolName.includes('_g1_') ? 'rhino_native_g1_get_canvas_graph'
      : 'rhino_native_snapshot_document_geometry';
  return names.includes(preferred) ? preferred : names.find(name => isRhinoFailureInspectionTool(name, failed));
};
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([key,v]) => JSON.stringify(key)+':'+canonical(v)).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
};
export const isUnchangedRhinoFailureReplay = (failed: Pick<ChatToolCall, 'toolName' | 'argumentsJson'> | undefined, toolName: string, args: Record<string, unknown>) => {
  if (!failed || failed.toolName !== toolName) return false;
  try { return canonical(JSON.parse(failed.argumentsJson)) === canonical(args); } catch { return true; }
};

export const hasRhinoFailureVerification = (messages: RecoveryMessages) =>
  hasCurrentRecoveryMarker(messages, RHINO_FAILURE_VERIFIED_MARKER);

export const isRhinoFailureReadOnlyTool = (name: string, nativeReadOnly?: boolean) => (
  isRhinoFailureInspectionTool(name) || name === 'web_search' || (name.startsWith('rhino_native_') && nativeReadOnly === true)
);
