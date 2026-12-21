import type { ChatToolCall } from '../chat/model/chatTypes';
import type { RhinoNativeTool } from './rhinoProtocol';
import { getRhinoNativeWorkflowPhase, isRhinoNativeReadOnlyPhase } from './rhinoWorkflow';

export const RHINO_ARGUMENT_REJECTION = 'rhino_native_argument_validation';
export const RHINO_RUNTIME_COMPATIBILITY_REJECTION = 'rhino_native_runtime_compatibility';
export const RHINO_SCRIPT_PREFLIGHT_REJECTION = 'rhino_native_script_preflight';
export const RHINO_HEADLESS_GEOMETRY_REJECTION = 'rhino_headless_geometry_rejection';
export type RhinoGhReflectionRecoveryState = 'none' | 'inspect' | 'continue' | 'complete' | 'failed';

/** Only local validation or the static script checker supplies all three negative execution flags.
 * A different correction target (e.g. GH reflection) has its own recovery path. */
export function isLocalRhinoScriptRejection(call: ChatToolCall, r: Record<string, unknown>) {
  return call.status === 'error' && /^rhino_native_run_(?:python|csharp)$/.test(call.toolName)
    && (r.kind === RHINO_SCRIPT_PREFLIGHT_REJECTION || r.kind === RHINO_ARGUMENT_REJECTION && r.stage === 'input_validation')
    && r.toolName === call.toolName && r.correctionTool === call.toolName
    && r.dispatched === false && r.documentChanged === false && r.scriptExecuted === false
    && !r.cancelled && !r.outcomeUnknown && !r.resultOmitted && !r.reusedCompletedReceipt
    && !r.geometryVerification && !r.partialWriteEvidence && !r.officialTargetMismatch
    && !r.documentWriteWasDispatched && !r.writeFailed && r.code !== 'NATIVE_EXECUTION_OUTCOME_UNKNOWN';
}

/** Scope only local script corrections to a verified draft revision. Keep the
 * full history for duplicate detection, unresolved writes and read budgets. */
export function rhinoScriptCorrectionWindow(calls: ChatToolCall[], isVerifiedWrite: (call: ChatToolCall) => boolean) {
  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i];
    if (call.status === 'completed' && /^rhino_native_run_(?:python|csharp)$/.test(call.toolName)
      && isVerifiedWrite(call)) return calls.slice(i + 1);
  }
  return calls;
}

/** Tracks the narrowly-scoped GH reflection fallback without inferring success from text. */
export const rhinoGhReflectionRecoveryState = (calls: ChatToolCall[], continuationIssued = false): RhinoGhReflectionRecoveryState => {
  let rejectionIndex = -1;
  calls.forEach((call, index) => {
    try {
      const receipt = JSON.parse(call.resultJson || '{}');
      if (receipt.kind === RHINO_SCRIPT_PREFLIGHT_REJECTION && receipt.dispatched === false
        && Array.isArray(receipt.issues)
        && receipt.issues.some((issue: { code?: unknown }) => issue?.code === 'rhino_gh_reflection_scan')) rejectionIndex = index;
    } catch { /* Unknown receipts do not enter this recovery path. */ }
  });
  if (rejectionIndex < 0) return 'none';

  const later = calls.slice(rejectionIndex + 1);
  const inspection = later.find(call => call.toolName === 'rhino_native_g2_get_canvas_graph');
  if (!inspection) return 'inspect';
  if (inspection.status !== 'completed') return inspection.status === 'pending' || inspection.status === 'running' ? 'inspect' : 'failed';
  try { if (JSON.parse(inspection.resultJson || '{}').reusedCompletedReceipt) return 'failed'; } catch { /* Native read receipts may be plain text. */ }

  const following = later.slice(later.indexOf(inspection) + 1);
  const buildCalls = following.filter(call => {
    if (!call.toolName.startsWith('rhino_native_')) return false;
    const phase = getRhinoNativeWorkflowPhase(call.toolName);
    return ['build', 'connect', 'solve', 'write'].includes(phase);
  });
  if (buildCalls.some(call => call.status === 'completed')) return 'complete';
  if (buildCalls.some(call => call.status === 'error' || call.status === 'cancelled')) return 'failed';
  return continuationIssued ? 'failed' : 'continue';
};

/** Only local pre-dispatch failures may be repaired; never infer this from an error string. */
export class RhinoNativeArgumentError extends Error {
  constructor(message: string, public readonly correctionTool?: string) {
    super(message);
    this.name = 'RhinoNativeArgumentError';
  }
}

export type RhinoScriptIssue = { code: string; line: number; api: string; actualType: string; instruction: string };

/** Created only by the local static checker, before the original script is sent. */
export class RhinoNativeScriptPreflightError extends RhinoNativeArgumentError {
  constructor(public readonly issues: RhinoScriptIssue[], correctionTool: string) {
    super(issues.map(issue => `Line ${issue.line}: ${issue.api}: ${issue.actualType}. ${issue.instruction}`).join('\n'), correctionTool);
    this.name = 'RhinoNativeScriptPreflightError';
  }
}

/** Retry is permitted only for a known pre-execution host failure with a verified zero geometry delta. */
export class RhinoNativeRuntimeCompatibilityError extends Error {
  readonly correctionTool = 'rhino_native_run_python';
  constructor(message: string, public readonly geometryVerification: Record<string, unknown>) {
    super(message);
    this.name = 'RhinoNativeRuntimeCompatibilityError';
  }
}

export const rhinoArgumentRepairCount = (calls: ChatToolCall[], toolName?: string) => calls.filter(call => {
  if (toolName && call.toolName !== toolName) return false;
  try {
    const result = JSON.parse(call.resultJson || '{}');
    return ([RHINO_ARGUMENT_REJECTION, RHINO_SCRIPT_PREFLIGHT_REJECTION].includes(result.kind) && result.dispatched === false)
      || (result.kind === RHINO_RUNTIME_COMPATIBILITY_REJECTION && result.documentChanged === false && result.scriptExecuted === false)
      || (result.kind === RHINO_HEADLESS_GEOMETRY_REJECTION && result.documentChanged === false)
      || (result.kind === 'rhino_geometry_preflight' && result.documentChanged === false);
  } catch { return false; }
}).length;

export function headlessGeometryRepairExhausted(calls: ChatToolCall[], toolName: string) {
  let total = 0;
  let consecutive = 0;
  for (const call of calls) {
    if (call.toolName !== toolName) continue;
    try {
      const receipt = JSON.parse(call.resultJson || '{}');
      if (call.status === 'completed' && receipt.committed === true && !receipt.reusedCompletedReceipt) consecutive = 0;
      if (receipt.kind === RHINO_HEADLESS_GEOMETRY_REJECTION && receipt.documentChanged === false) {
        total++;
        consecutive++;
      }
    } catch { /* Unknown receipts cannot authorize retries or reset the budget. */ }
  }
  return consecutive >= 2 || total >= 6;
}

export const headlessGeometryRejection = (toolName: string, error: Error & { dispatched: boolean; reason?: 'removal_not_authorized' | 'ineffective_transform' | 'conflicting_preserve_ids' }, args: Record<string, unknown>) => ({
  kind: RHINO_HEADLESS_GEOMETRY_REJECTION,
  correctionTool: toolName,
  operation: typeof args.operation === 'string' ? args.operation.slice(0, 50) : undefined,
  part: typeof args.name === 'string' ? args.name.trim().slice(0, 100) : undefined,
  error: error.message,
  dispatched: error.dispatched,
  documentChanged: false,
  ...(!error.dispatched && error.reason === 'conflicting_preserve_ids' ? {
    reason: error.reason, instruction: error.message,
  } : !error.dispatched && error.reason === 'ineffective_transform' ? {
    reason: error.reason, instruction: error.message,
  } : args.operation === 'remove' && !error.dispatched && error.reason === 'removal_not_authorized' ? {
    reason: 'removal_not_authorized',
    instruction: 'The delete did not run. Do not retry deletion. Inspect existing IDs and use authorized non-delete modeling operations that preserve the existing assembly, or leave this change pending.',
  } : args.operation === 'remove' && error.message.startsWith('WOULD_EMPTY_WORKSPACE:') ? {
    reason: 'would_empty_workspace',
    instruction: 'Deletion was rejected. Build replacement parts first, then remove the obsolete IDs. The unchanged draft does not complete this request.',
  } : args.operation === 'difference' ? {
    instruction: 'Inspect the body and cutter IDs, bounds and intended opening. Correct the intersection geometry, keeping the original difference operation and part name. If the inspected prismatic cutter ends short, use cutterExtension when the host advertises it. Changing removedMaterialPoints alone cannot extend the cut. A rejection leaves the original body and cutters in the checkpoint.',
  } : { instruction: 'The trusted Rhino kernel rejected this geometry without saving a change to the working document. Correct the failed part using its original name and the zero-based vertex, edge and face indices in the diagnostic. Keep previously committed objects.' }),
});

/** Independent read searches do not share an unresolved repair chain once a real
 * successful call intervenes. Keep a total cap; writes retain the old strict budget.
 */
export function rhinoArgumentRepairExhausted(calls: ChatToolCall[], tool: RhinoNativeTool, writeLimit = 1): boolean {
  if (!tool.readOnly) return rhinoArgumentRepairCount(calls, tool.name) >= writeLimit;
  if (rhinoArgumentRepairCount(calls, tool.name) >= 4) return true;
  let chain: ChatToolCall[] = [];
  for (const call of calls) {
    if (call.toolName !== tool.name) continue;
    if (call.status === 'completed') {
      try { if (JSON.parse(call.resultJson || '{}').reusedCompletedReceipt) continue; } catch { /* Keep actual completed read receipts. */ }
      chain = [];
    } else chain.push(call);
  }
  return rhinoArgumentRepairCount(chain, tool.name) >= 1;
}

export const rhinoArgumentRejection = (tool: RhinoNativeTool, error: Error) => ({
  correctionTool: error instanceof RhinoNativeArgumentError ? error.correctionTool ?? tool.name : undefined,
  kind: error instanceof RhinoNativeScriptPreflightError ? RHINO_SCRIPT_PREFLIGHT_REJECTION : RHINO_ARGUMENT_REJECTION,
  ...(error instanceof RhinoNativeScriptPreflightError ? { scriptExecuted: false, documentChanged: false, issues: error.issues }
    : error instanceof RhinoNativeArgumentError ? { stage: 'input_validation', scriptExecuted: false, documentChanged: false } : {}),
  toolName: tool.name,
  error: error.message,
  dispatched: false,
  required: tool.inputSchema.required || [],
  inputSchema: tool.inputSchema,
  instruction: tool.name === 'rhino_native_headless_build'
    ? 'No geometry was written. Inspect the current inventory, omit unused optional fields, and send only the arguments required for the intended operation. For Boolean difference create any missing cutter as a separate solid first, then use the confirmed subject and cutter IDs in order. Verify the cut before continuing with other features.'
    : error instanceof RhinoNativeScriptPreflightError && error.correctionTool === tool.name
      ? 'The local checker did not send or execute this script. Follow verificationAdvice for the remaining correction budget. Fix all listed issues together. Never repeat a script, replay completed work or retry an uncertain write.'
      : 'Local validation rejected the input before dispatch. Correct all related arguments using the offered tool schema and the specific error. Keep the chosen input variant when possible. Never repeat a completed write or retry an uncertain dispatch.',
});

export const rhinoArgumentRepairInstruction = (toolName: string) => (
  `A typed Rhino preflight/runtime compatibility check rejected ${toolName}. Read its exact receipt to distinguish local script/type validation from a host startup failure. Follow correctionTool and the remaining allowance in the exact tool receipt; do not repeat the rejected arguments unchanged or any previously completed write. Continue from successful receipts and verify the final document before reporting completion.`
);

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};

/** In repair/refinement, reuse identical completed writes instead of replaying them. */
export const completedRhinoWriteReceipt = (calls: ChatToolCall[], tool: RhinoNativeTool, args: Record<string, unknown>, refining = false): ChatToolCall | undefined => {
  if (tool.readOnly || isRhinoNativeReadOnlyPhase(getRhinoNativeWorkflowPhase(tool.name)) || (!refining && !rhinoArgumentRepairCount(calls))) return undefined;
  return calls.find(call => {
    if (call.toolName !== tool.name || call.status !== 'completed' || !call.resultJson) return false;
    try { return canonical(JSON.parse(call.argumentsJson)) === canonical(args); } catch { return false; }
  });
};

/** A text-only reply cannot turn an unexecuted rejected command into a success. */
export const unresolvedRhinoArgumentRejection = (calls: ChatToolCall[]) => {
  let lastIndex = -1;
  calls.forEach((call, index) => { if (rhinoArgumentRepairCount([call]) > 0) lastIndex = index; });
  if (lastIndex < 0) return undefined;
  const rejected = calls[lastIndex];
  let correctionTool: string | undefined;
  let headlessPart: string | undefined;
  let headlessRejection = false;
  try {
    const receipt = JSON.parse(rejected.resultJson || '{}');
    if (typeof receipt.correctionTool === 'string') correctionTool = receipt.correctionTool;
    headlessRejection = receipt.kind === RHINO_HEADLESS_GEOMETRY_REJECTION;
    if (headlessRejection && receipt.reason !== 'ineffective_transform' && typeof receipt.part === 'string') headlessPart = receipt.part;
  } catch { /* Keep the original tool name when the receipt is unstructured. */ }
  const laterCalls = calls.slice(lastIndex + 1);
  const repaired = laterCalls.some(call => {
    if (call.status !== 'completed') return false;
    try {
      const receipt = JSON.parse(call.resultJson || '{}');
      if (receipt.reusedCompletedReceipt) return false;
      if (headlessRejection) {
        if (call.toolName !== rejected.toolName || receipt.committed !== true) return false;
        const name = JSON.parse(call.argumentsJson || '{}').name;
        return !headlessPart || typeof name === 'string' && name.trim().slice(0, 100) === headlessPart;
      }
    } catch { if (headlessRejection) return false; }
    const phase = getRhinoNativeWorkflowPhase(call.toolName);
    return call.toolName === rejected.toolName || (call.toolName.startsWith('rhino_native_')
      && phase !== 'lifecycle' && !isRhinoNativeReadOnlyPhase(phase));
  });
  if (repaired) return undefined;
  if (correctionTool) return { ...rejected, toolName: correctionTool };
  return rejected;
};
