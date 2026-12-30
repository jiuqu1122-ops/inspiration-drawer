import type { CanvasUndoSnapshot } from '../../types/canvasRuntime';
import { normalizeInterruptedCanvasAiRun } from '../../utils/canvasSerialization';
import { getCanvasWorkflowGroup } from '../../utils/canvasWorkflowRuntime';
import { getCanvasWorkflowRuntimeSnapshots } from '../canvasWorkflowInternalSlots';
import { canvasImageNeedsRecovery } from '../canvasImageOutputPlan';
import type { CanvasImageItem } from '../canvasModel';

function hasImageJob(node: CanvasImageItem, active?: ReadonlySet<string>) {
  if (node.chatBatchSlot) return ['pending', 'completed'].includes(node.chatBatchSlot.status);
  const ai = node.ai;
  if (ai?.type !== 'image-generator') return false;
  return active?.has(node.id) || ai.status === 'working' || ai.status === 'success'
    || canvasImageNeedsRecovery(ai)
    || ai.outputs?.some(output => output.status === 'success' || output.status === 'working'
      || output.status === 'recovery' || output.path || output.url || output.sourceUrl);
}

// Undoing "expand workflow" can replace several nodes with their original
// module. Allow it only when the module already holds the same results.
function storedInModule(node: CanvasImageItem, before: ReadonlyMap<string, CanvasImageItem>) {
  const group = getCanvasWorkflowGroup(node);
  if (!group || node.ai?.status === 'working' || canvasImageNeedsRecovery(node.ai)) return false;
  const module = before.get(group.module.id);
  if (module?.ai?.type !== 'workflow') return false;
  const saved = getCanvasWorkflowRuntimeSnapshots(module.ai.workflowRuntime)
    .find(entry => entry.templateId === group.templateId)?.ai;
  const outputs = node.ai?.outputs;
  return !!outputs?.length && outputs.every(output => saved?.outputs?.some(original =>
    original.id === output.id && original.status === output.status
    && original.clientRequestId === output.clientRequestId && original.path === output.path
    && original.url === output.url && original.sourceUrl === output.sourceUrl));
}

/**
 * History describes edits to the graph. A generation receipt and its output
 * slots advance independently, even while the user is dragging the node.
 * Never roll them back, or remove the node a pending callback is targeting.
 */
export function prepareCanvasUndo(
  snapshot: CanvasUndoSnapshot,
  live: readonly CanvasImageItem[],
  activeRunNodeIds?: ReadonlySet<string>,
): CanvasUndoSnapshot | null {
  const before = new Map(snapshot.items.map(node => [node.id, node]));
  const current = new Map(live.map(node => [node.id, node]));
  for (const node of live) {
    if (!hasImageJob(node, activeRunNodeIds)) continue;
    const previous = before.get(node.id);
    if (previous && previous.ai?.type === node.ai?.type
      && previous.chatBatchSlot?.batchId === node.chatBatchSlot?.batchId) continue;
    // Stop at creation rather than producing an orphaned node without its inputs.
    if (activeRunNodeIds?.has(node.id) || !storedInModule(node, before)) return null;
  }

  const items = snapshot.items.map(previous => {
    const node = current.get(previous.id);
    if (!node) {
      // An explicit deletion is undoable. If the runner has since exited,
      // restore a recoverable receipt, never an unowned spinner.
      if (previous.ai?.type === 'image-generator') {
        return normalizeInterruptedCanvasAiRun(previous, activeRunNodeIds);
      }
      if (previous.chatBatchSlot?.status === 'pending') {
        return { ...normalizeInterruptedCanvasAiRun(previous),
          chatBatchSlot: { ...previous.chatBatchSlot, status: 'cancelled' as const } };
      }
      return previous;
    }
    if (node.chatBatchSlot && node.chatBatchSlot.batchId === previous.chatBatchSlot?.batchId) {
      return { ...previous, item: node.item, ai: node.ai, chatBatchSlot: node.chatBatchSlot };
    }
    const ai = node.ai;
    if (ai?.type !== 'image-generator' || previous.ai?.type !== ai.type) return previous;
    return {
      ...previous,
      ai: {
        ...previous.ai,
        status: ai.status,
        error: ai.error,
        generatedAt: ai.generatedAt,
        outputs: ai.outputs,
        imageClientRequestId: ai.imageClientRequestId,
        imageExpectedOutputCount: ai.imageExpectedOutputCount,
        imageOutputMode: ai.imageOutputMode,
      },
    };
  });
  return { ...snapshot, items };
}
