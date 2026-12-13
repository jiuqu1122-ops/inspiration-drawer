import type { CanvasAiItemData, CanvasImageItem } from '../canvasModel';

const isRecord = (value: unknown) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// Imports and old canvas JSON are untyped at runtime. Keep singleton records
// (including historical local routes) and avoid cloning valid lists.
function recordList<T>(value: T[] | undefined) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return isRecord(value) ? [value as T] : [];
  return value.every(isRecord) ? value : value.filter(isRecord);
}

export function restoreCanvasAiLists<T extends Partial<CanvasAiItemData>>(ai: T): T {
  const providerCandidates = recordList(ai.providerCandidates);
  const referenceRoles = recordList(ai.referenceRoles);
  let outputs = ai.outputs;
  if (outputs !== undefined && !Array.isArray(outputs)) {
    outputs = recordList(outputs);
  } else if (outputs && !outputs.every(isRecord)) {
    // Workflow output, recovery and retry slots are positional. Filtering a
    // missing slot would associate a later result with the wrong request.
    outputs = outputs.map((output, index) => isRecord(output) ? output : {
      id: `unreadable-output-${index}`, status: 'error', error: '此位置的历史输出记录不完整',
    });
  }
  if (providerCandidates === ai.providerCandidates && referenceRoles === ai.referenceRoles && outputs === ai.outputs) return ai;
  return { ...ai, providerCandidates, referenceRoles, outputs };
}

export function restoreCanvasNodeLists(item: CanvasImageItem): CanvasImageItem {
  const ai = item.ai && restoreCanvasAiLists(item.ai);
  const inputs = item.inputs === undefined || Array.isArray(item.inputs)
    ? item.inputs : typeof item.inputs === 'string' && item.inputs ? [item.inputs] : [];
  return ai === item.ai && inputs === item.inputs ? item : { ...item, ai, inputs };
}
