import { getCanvasWorkflowTemplateFromNode } from '../../utils/canvasItemSelectors';
import { getCanvasWorkflowOutputSlotTemplates } from '../../utils/canvasWorkflowRuntime';
import { getStableAiImageResultSource } from '../aiImageResultRecovery';
import { isCanvasAiGeneratorType } from '../canvasAiRuntime';
import type { CanvasAiGeneratedOutput, CanvasImageItem, CanvasWorkflowRuntimeNodeSnapshot } from '../canvasModel';
import { directGeneratedImageUrl } from '../generatedImageCache';

export function canvasImageResultSource(output: Pick<CanvasAiGeneratedOutput, 'url' | 'sourceUrl'>) {
  for (const source of [output.sourceUrl, output.url]) {
    if (!source || !/^\s*https:\/\//i.test(source)) continue;
    const stable = getStableAiImageResultSource(source);
    if (stable) return stable;
  }
  return null;
}

export function canvasImagePreviewSources(preview: string, display: string, result?: string | null) {
  const direct = directGeneratedImageUrl(result || display);
  return [...new Set([preview, display, result || '', direct].filter(Boolean))];
}

// A pending download from a previous webview cannot still be running. Do not
// start a parallel download while the current session's drawer owns the job.
export function isRestoredPendingImage(output: CanvasAiGeneratedOutput) {
  return output.cacheStatus === 'pending' && !output.path
    && (!output.generatedAt || output.generatedAt < performance.timeOrigin)
    && !!canvasImageResultSource(output);
}

// A workflow's preview IDs belong to the module. The drawer asset and the
// persisted output belong to the internal generator, so keep its real ID.
export function canvasOutputCacheSlots(item: CanvasImageItem): (CanvasAiGeneratedOutput | undefined)[] {
  const ai = item.ai;
  if (!ai) return [];
  if (ai.type !== 'workflow') return isCanvasAiGeneratorType(ai.type) ? ai.outputs || [] : [];
  const workflow = getCanvasWorkflowTemplateFromNode(item);
  if (!workflow) return ai.outputs || [];
  const runtime = ai.workflowRuntime;
  const snapshots = Array.isArray(runtime)
    ? Object.fromEntries(runtime.filter(Boolean).map(snapshot => [snapshot.templateId, snapshot]))
    : runtime?.nodeSnapshots;
  if (ai.workflowOutputMode === 'final') {
    return (ai.outputs || []).map(output => {
      const stored = output.nodeId && snapshots?.[output.nodeId]?.ai?.outputs?.find(candidate =>
        candidate.clientRequestId === output.clientRequestId && candidate.taskId === output.taskId
        && candidate.sourceUrl === output.sourceUrl && candidate.url === output.url);
      return stored && stored.id ? { ...output, id: stored.id } : output;
    });
  }
  return getCanvasWorkflowOutputSlotTemplates(workflow, 'all').map(({ node, index }) => {
    const output = snapshots?.[node.id]?.ai?.outputs?.[index];
    return output ? { ...output, nodeId: node.id } : undefined;
  });
}

// A folded workflow can hold both a public output and an internal snapshot.
// Replace only the arrays that own a matching result, keeping slot bindings,
// unrelated nodes and the legacy array format intact.
export function mapCanvasOutputCache(
  item: CanvasImageItem,
  update: (output: CanvasAiGeneratedOutput, index: number, templateId?: string) => CanvasAiGeneratedOutput,
) {
  const ai = item.ai;
  if (!ai) return item;
  const mapOutputs = (outputs?: CanvasAiGeneratedOutput[], templateId?: string) => {
    if (!Array.isArray(outputs)) return outputs;
    let changed = false;
    const next = outputs.map((output, index) => {
      const replacement = update(output, index, templateId);
      if (replacement !== output) changed = true;
      return replacement;
    });
    return changed ? next : outputs;
  };
  const outputs = mapOutputs(ai.outputs);
  let runtime = ai.workflowRuntime;
  if (ai.type === 'workflow' && runtime) {
    let changed = false;
    const patchSnapshot = (snapshot: CanvasWorkflowRuntimeNodeSnapshot, key?: string) => {
      if (!snapshot?.ai?.outputs?.length) return snapshot;
      const patched = mapOutputs(snapshot.ai.outputs, snapshot.templateId || key);
      if (patched === snapshot.ai.outputs) return snapshot;
      changed = true;
      return { ...snapshot, ai: { ...snapshot.ai, outputs: patched } };
    };
    if (Array.isArray(runtime)) {
      const next = runtime.map(snapshot => patchSnapshot(snapshot));
      if (changed) runtime = next;
    } else if (runtime.nodeSnapshots) {
      const entries = Object.entries(runtime.nodeSnapshots).map(([key, snapshot]) =>
        [key, patchSnapshot(snapshot, key)] as const);
      if (changed) runtime = { ...runtime, nodeSnapshots: Object.fromEntries(entries) };
    }
  }
  return outputs === ai.outputs && runtime === ai.workflowRuntime ? item
    : { ...item, ai: { ...ai, outputs, workflowRuntime: runtime } };
}
