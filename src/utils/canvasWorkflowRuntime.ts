import type {
  CanvasAiGeneratedOutput,
  CanvasImageItem,
  CanvasWorkflowRuntime,
  CanvasWorkflowRuntimeNodeSnapshot,
} from '../features/canvasModel';
import type {
  CanvasWorkflowNodeTemplate,
  CanvasWorkflowTemplate,
} from '../features/canvasTemplates';
import { clamp } from '../features/common';
import {
  CANVAS_AI_MAX_OUTPUT_COUNT,
  CANVAS_WORKFLOW_MAX_OUTPUT_SLOTS,
} from '../features/canvasAiNodeLayout';
import {
  getCanvasAiMediaType,
  isCanvasAiGeneratorType,
  isCanvasWorkflowGeneratorType,
} from '../features/canvasAiRuntime';
import { recoverCanvasAiOutputWithUsableResult } from '../features/canvasAiOutputs';
import {
  collectCanvasWorkflowInternalSlotBindings,
  getCanvasWorkflowRuntimeSnapshots,
  isReplaceableInternalImageSlot,
  normalizeCanvasWorkflowRuntime,
} from '../features/canvasWorkflowInternalSlots';
import { normalizeCanvasWorkflowUserInput } from '../features/canvasWorkflowUserInput';
import type { CanvasWorkflowExpandedGroup } from '../types/canvasWorkflow';
import { CANVAS_AI_DEFAULT_ASPECT_RATIO } from './canvasAiAspectRatio';
import { CANVAS_AI_DEFAULT_COUNT } from './canvasAiConfig';
import {
  getCanvasAiOutputSize,
  getCanvasWorkflowTemplateFromNode,
  isCanvasAgentTextTarget,
} from './canvasItemSelectors';
import { cloneDrawerValue } from './canvasSerialization';

// Render projections contain only primitive output fields. In particular, never
// normalize/clone runtime items, prompts, slot assets or image payload containers
// just to measure a node. Writers replace ai/runtime/outputs references.
const previewOutputFields = ['id', 'mediaType', 'assetType', 'url', 'path', 'thumbnail', 'name',
  'status', 'cacheStatus', 'workflowDownloadPending', 'error', 'generatedAt', 'width', 'height', 'nodeId', 'nodeLabel'] as const;
const projectPreviewOutput = (output: CanvasAiGeneratedOutput): CanvasAiGeneratedOutput => {
  const fields = previewOutputFields.flatMap(key => output[key] === undefined ? [] : [[key, output[key]]]);
  return Object.freeze(Object.fromEntries(fields)) as CanvasAiGeneratedOutput;
};

const previewCache = new WeakMap<NonNullable<CanvasImageItem['ai']>, {
  id: string; outputs?: CanvasAiGeneratedOutput[]; runtime: unknown;
  workflow: CanvasWorkflowTemplate | null; mode?: 'final' | 'all';
  count?: number; aspectRatio?: string; mediaType: string; result: CanvasAiGeneratedOutput[];
}>();

const emptyPreviewData = {};
const workflowPreviewDataCache = new WeakMap<CanvasWorkflowTemplate,
  WeakMap<object, Map<string, CanvasAiGeneratedOutput[]>>>();
const getWorkflowPreviewDataCache = (workflow: CanvasWorkflowTemplate, data: unknown) => {
  let byData = workflowPreviewDataCache.get(workflow);
  if (!byData) { byData = new WeakMap(); workflowPreviewDataCache.set(workflow, byData); }
  const key = data && typeof data === 'object' ? data as object : emptyPreviewData;
  let byNode = byData.get(key);
  if (!byNode) { byNode = new Map(); byData.set(key, byNode); }
  return byNode;
};
const cacheWorkflowPreviewData = (cache: Map<string, CanvasAiGeneratedOutput[]>, key: string, result: CanvasAiGeneratedOutput[]) => {
  if (cache.size >= 32 && !cache.has(key)) cache.delete(cache.keys().next().value!);
  cache.set(key, result);
};

// Also supports legacy snapshot arrays without traversing item/ai contents or
// normalizing internalSlotBindings. These references are read, never modified.
const readRuntimeOutputArrays = (value: unknown) => {
  const byTemplateId = new Map<string, CanvasAiGeneratedOutput[]>();
  if (!value || typeof value !== 'object') return byTemplateId;
  const entries = Array.isArray(value)
    ? value.map(snapshot => ['', snapshot] as const)
    : Object.entries((value as CanvasWorkflowRuntime).nodeSnapshots || {});
  for (const [key, candidate] of entries) {
    if (!candidate || typeof candidate !== 'object') continue;
    const snapshot = candidate as CanvasWorkflowRuntimeNodeSnapshot;
    const templateId = String(snapshot.templateId || key).trim().slice(0, 160);
    if (templateId && Array.isArray(snapshot.ai?.outputs)) {
      byTemplateId.set(templateId, snapshot.ai.outputs);
    }
  }
  return byTemplateId;
};

export const getCanvasWorkflowAllRuntimeOutputSlots = (
  canvasItem: CanvasImageItem,
  workflow: CanvasWorkflowTemplate
): CanvasAiGeneratedOutput[] => {
  const cache = getWorkflowPreviewDataCache(workflow, canvasItem.ai?.workflowRuntime);
  const key = `all:${canvasItem.id}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const drafts = createCanvasWorkflowPreviewDrafts(canvasItem, workflow, 'all');
  const outputsByTemplateId = readRuntimeOutputArrays(canvasItem.ai?.workflowRuntime);
  const result = drafts.map((rawDraft) => {
    const draft = projectPreviewOutput(rawDraft);
    const nodeId = draft.nodeId || '';
    const outputIndex = Number(draft.id.split('_').pop()) || 0;
    const snapshotOutputs = outputsByTemplateId.get(nodeId);
    const output = Array.isArray(snapshotOutputs)
      ? snapshotOutputs[outputIndex] as CanvasAiGeneratedOutput | undefined
      : undefined;
    if (!output) return draft;
    return {
      ...draft,
      ...projectPreviewOutput(output),
      id: draft.id,
      name: output.name || draft.name,
      nodeId: draft.nodeId,
      nodeLabel: draft.nodeLabel,
    };
  }).map(projectPreviewOutput);
  Object.freeze(result);
  cacheWorkflowPreviewData(cache, key, result);
  return result;
};

const buildCanvasAiOutputPreviewSlots = (canvasItem: CanvasImageItem): CanvasAiGeneratedOutput[] => {
  if (!isCanvasAiGeneratorType(canvasItem?.ai?.type) && canvasItem?.ai?.type !== 'workflow') return [];
  const outputs = canvasItem.ai.outputs || [];
  const workflow = getCanvasWorkflowTemplateFromNode(canvasItem);
  if (workflow) {
    if (canvasItem.ai.workflowOutputMode !== 'final') {
      return getCanvasWorkflowAllRuntimeOutputSlots(canvasItem, workflow);
    }
    const drafts = createCanvasWorkflowPreviewDrafts(canvasItem, workflow);
    if (outputs.length === 0) return drafts;
    const usedOutputIds = new Set<string>();
    const merged = drafts.map((draft, index) => {
      const output = outputs.find(item => item.id === draft.id && !usedOutputIds.has(item.id))
        || outputs[index];
      if (!output) return draft;
      if (output.id) usedOutputIds.add(output.id);
      return recoverCanvasAiOutputWithUsableResult({
        ...draft,
        ...projectPreviewOutput(output),
        id: output.id || draft.id,
        name: output.name || draft.name,
      });
    });
    const extras = outputs.filter(output => output.id && !usedOutputIds.has(output.id));
    return [...merged, ...extras.map(output => recoverCanvasAiOutputWithUsableResult(projectPreviewOutput(output)))];
  }
  if (outputs.length > 0) return outputs.map(output => recoverCanvasAiOutputWithUsableResult(projectPreviewOutput(output)));
  const count = clamp(Math.round(Number(canvasItem.ai.count) || CANVAS_AI_DEFAULT_COUNT), 1, CANVAS_AI_MAX_OUTPUT_COUNT);
  const size = getCanvasAiOutputSize(canvasItem.ai.aspectRatio || CANVAS_AI_DEFAULT_ASPECT_RATIO);
  return Array.from({ length: count }, (_, index) => ({
    id: `${canvasItem.id}_idle_output_${index}`,
    mediaType: getCanvasAiMediaType(canvasItem.ai),
    name: `Output #${index + 1}`,
    width: size.width,
    height: size.height,
  }));
};

export const getCanvasAiOutputPreviewSlots = (canvasItem?: CanvasImageItem | null): CanvasAiGeneratedOutput[] => {
  const ai = canvasItem?.ai;
  if (!canvasItem || !ai || (!isCanvasAiGeneratorType(ai.type) && ai.type !== 'workflow')) return [];
  const workflow = getCanvasWorkflowTemplateFromNode(canvasItem);
  const mediaType = getCanvasAiMediaType(ai);
  const cached = previewCache.get(ai);
  if (cached && cached.id === canvasItem.id && cached.outputs === ai.outputs
    && cached.runtime === ai.workflowRuntime && cached.workflow === workflow
    && cached.mode === ai.workflowOutputMode && cached.count === ai.count
    && cached.aspectRatio === ai.aspectRatio && cached.mediaType === mediaType) return cached.result;
  const mode = ai.workflowOutputMode === 'final' ? 'final' : 'all';
  const dataCache = workflow ? getWorkflowPreviewDataCache(workflow,
    mode === 'final' ? ai.outputs : ai.workflowRuntime) : undefined;
  const dataKey = `${mode}:${canvasItem.id}`;
  const built = dataCache?.get(dataKey) || buildCanvasAiOutputPreviewSlots(canvasItem);
  const result = Object.isFrozen(built) ? built : built.map(projectPreviewOutput);
  Object.freeze(result);
  if (dataCache) cacheWorkflowPreviewData(dataCache, dataKey, result);
  previewCache.set(ai, { id: canvasItem.id, outputs: ai.outputs, runtime: ai.workflowRuntime,
    workflow, mode: ai.workflowOutputMode, count: ai.count, aspectRatio: ai.aspectRatio, mediaType, result });
  return result;
};

// A user action may need provenance (for example the original output prompt).
// Resolve that single output here instead of carrying execution metadata into
// every readonly preview or copying any surrounding runtime snapshots.
export const getCanvasAiOutputForAction = (
  canvasItem: CanvasImageItem, preview: CanvasAiGeneratedOutput, outputIndex: number,
): CanvasAiGeneratedOutput => {
  const ai = canvasItem.ai;
  const workflow = getCanvasWorkflowTemplateFromNode(canvasItem);
  let output: CanvasAiGeneratedOutput | undefined;
  if (workflow && ai?.workflowOutputMode !== 'final') {
    const slot = getCanvasWorkflowOutputSlotTemplates(workflow, 'all')[outputIndex];
    output = slot ? readRuntimeOutputArrays(ai?.workflowRuntime).get(slot.node.id)?.[slot.index] : undefined;
  } else {
    output = ai?.outputs?.find(value => value.id === preview.id) || ai?.outputs?.[outputIndex];
  }
  const slot = workflow ? getCanvasWorkflowOutputSlotTemplates(workflow,
    ai?.workflowOutputMode === 'final' ? 'final' : 'all')[outputIndex] : undefined;
  const prompt = output?.prompt || slot?.node.ai?.presetPrompt || slot?.node.item.content;
  return output || prompt ? recoverCanvasAiOutputWithUsableResult({ ...preview, ...output, id: preview.id, prompt,
    nodeId: preview.nodeId || output?.nodeId, nodeLabel: preview.nodeLabel || output?.nodeLabel,
    name: preview.name || output?.name }) : preview;
};

export const getCanvasWorkflowGeneratorNodes = (workflow: CanvasWorkflowTemplate) => (
  workflow.nodes.filter(node => isCanvasWorkflowGeneratorType(node.ai?.type))
);

export const getCanvasWorkflowTerminalNodeTemplates = (workflow: CanvasWorkflowTemplate) => {
  const generatorIds = new Set(getCanvasWorkflowGeneratorNodes(workflow).map(node => node.id));
  const upstreamGeneratorIds = new Set<string>();
  workflow.nodes.forEach(node => {
    if (!isCanvasWorkflowGeneratorType(node.ai?.type)) return;
    (node.inputs || []).forEach(inputId => {
      if (generatorIds.has(inputId)) upstreamGeneratorIds.add(inputId);
    });
  });
  const terminalNodes = getCanvasWorkflowGeneratorNodes(workflow).filter(node => !upstreamGeneratorIds.has(node.id));
  return terminalNodes.length > 0 ? terminalNodes : getCanvasWorkflowGeneratorNodes(workflow).slice(-1);
};

export const getCanvasWorkflowOutputLabel = (node: CanvasWorkflowNodeTemplate, index?: number) => {
  const label = node.ai?.presetLabel || node.item.name || '工作流输出';
  return index && index > 0 ? `${label} #${index + 1}` : label;
};

export const getCanvasWorkflowOutputSlotTemplates = (
  workflow: CanvasWorkflowTemplate,
  mode: 'final' | 'all' = 'final'
) => {
  const outputNodes = mode === 'all'
    ? getCanvasWorkflowGeneratorNodes(workflow)
    : getCanvasWorkflowTerminalNodeTemplates(workflow);
  const slots = outputNodes.flatMap(node => {
    const count = clamp(Math.round(Number(node.ai?.count) || CANVAS_AI_DEFAULT_COUNT), 1, CANVAS_WORKFLOW_MAX_OUTPUT_SLOTS);
    return Array.from({ length: count }, (_, index) => ({ node, index }));
  });
  const fallbackNode = outputNodes[outputNodes.length - 1] || workflow.nodes.find(node => isCanvasWorkflowGeneratorType(node.ai?.type)) || workflow.nodes[0];
  if (slots.length > 0) return slots.slice(0, CANVAS_WORKFLOW_MAX_OUTPUT_SLOTS);
  return fallbackNode ? [{ node: fallbackNode, index: 0 }] : [];
};

// Unlike execution drafts, placeholders for rendering need no prompt text,
// task identity or current timestamp. This also keeps reads deterministic.
const createCanvasWorkflowPreviewDrafts = (
  canvasItem: CanvasImageItem, workflow: CanvasWorkflowTemplate, mode: 'final' | 'all' = 'final',
): CanvasAiGeneratedOutput[] => {
  const slots = getCanvasWorkflowOutputSlotTemplates(workflow, mode);
  return (slots.length ? slots : [{ node: workflow.nodes[0], index: 0 }]).map((slot, index) => {
    const size = getCanvasAiOutputSize(slot.node.ai?.aspectRatio || CANVAS_AI_DEFAULT_ASPECT_RATIO);
    return { id: `${canvasItem.id}_workflow_${mode}_output_${slot.node.id}_${slot.index}`,
      name: getCanvasWorkflowOutputLabel(slot.node, slot.index) || `输出 ${index + 1}`,
      nodeId: slot.node.id, nodeLabel: getCanvasWorkflowOutputLabel(slot.node), ...size };
  });
};

export const createCanvasWorkflowOutputDrafts = (
  canvasItem: CanvasImageItem,
  workflow: CanvasWorkflowTemplate,
  status?: CanvasAiGeneratedOutput['status'],
  mode: 'final' | 'all' = 'final'
): CanvasAiGeneratedOutput[] => {
  const now = Date.now();
  const slots = getCanvasWorkflowOutputSlotTemplates(workflow, mode);
  return (slots.length > 0 ? slots : [{ node: workflow.nodes[0], index: 0 }]).map((slot, slotIndex) => {
    const size = getCanvasAiOutputSize(slot.node.ai?.aspectRatio || CANVAS_AI_DEFAULT_ASPECT_RATIO);
    const label = getCanvasWorkflowOutputLabel(slot.node, slot.index);
    return {
      id: `${canvasItem.id}_workflow_${mode}_output_${slot.node.id}_${slot.index}`,
      name: label || `输出 ${slotIndex + 1}`,
      assetType: slot.node.ai?.type === 'music-generator' ? 'audio' : getCanvasAiMediaType(slot.node.ai as CanvasImageItem['ai']),
      nodeId: slot.node.id,
      nodeLabel: getCanvasWorkflowOutputLabel(slot.node),
      prompt: slot.node.ai?.presetPrompt || slot.node.item.content || '',
      status,
      generatedAt: status ? now + slotIndex : undefined,
      width: size.width,
      height: size.height,
    };
  });
};

export const normalizeCanvasWorkflowRuntimeSnapshots = (value: unknown): CanvasWorkflowRuntimeNodeSnapshot[] => {
  return getCanvasWorkflowRuntimeSnapshots(value).map(snapshot => cloneDrawerValue(snapshot));
};

export const createCanvasWorkflowRuntimeSnapshots = (
  workflow: CanvasWorkflowTemplate,
  runtimeItems: CanvasImageItem[],
  idMap: Map<string, string>
): CanvasWorkflowRuntimeNodeSnapshot[] => (
  workflow.nodes.map(node => {
    const runtimeId = idMap.get(node.id);
    const runtimeItem = runtimeItems.find(item => item.id === runtimeId);
    if (!runtimeItem) return null;
    return {
      templateId: node.id,
      item: {
        content: runtimeItem.item.content,
        name: runtimeItem.item.name,
        remark: runtimeItem.item.remark,
        remarks: runtimeItem.item.remarks,
      },
      ai: runtimeItem.ai
        ? {
          prompt: runtimeItem.ai.prompt,
          status: runtimeItem.ai.status,
          error: runtimeItem.ai.error,
          generatedAt: runtimeItem.ai.generatedAt,
          imageClientRequestId: runtimeItem.ai.imageClientRequestId,
          outputs: cloneDrawerValue(runtimeItem.ai.outputs || []),
        }
        : undefined,
    } as CanvasWorkflowRuntimeNodeSnapshot;
  }).filter((item): item is CanvasWorkflowRuntimeNodeSnapshot => !!item)
);

export const getCanvasWorkflowGroup = (canvasItem?: CanvasImageItem | null): CanvasWorkflowExpandedGroup | null => {
  const group = canvasItem?.workflowGroup;
  if (!group || typeof group !== 'object') return null;
  const record = group as Partial<CanvasWorkflowExpandedGroup>;
  if (!record.groupId || !record.templateId || !record.workflowId || !record.module) return null;
  return record as CanvasWorkflowExpandedGroup;
};

export const createCanvasWorkflowRuntimeValue = (
  workflow: CanvasWorkflowTemplate,
  runtimeItems: CanvasImageItem[],
  idMap: Map<string, string>,
  previousRuntime?: unknown,
): CanvasWorkflowRuntime => {
  const previous = normalizeCanvasWorkflowRuntime(previousRuntime);
  const snapshots = createCanvasWorkflowRuntimeSnapshots(workflow, runtimeItems, idMap);
  return {
    ...previous,
    nodeSnapshots: Object.fromEntries(snapshots.map(snapshot => [snapshot.templateId, snapshot])),
    internalSlotBindings: collectCanvasWorkflowInternalSlotBindings({
      workflow,
      runtimeItems,
      idMap,
      previousRuntime,
    }),
  };
};

export const applyCanvasWorkflowRuntimeSnapshots = (
  workflow: CanvasWorkflowTemplate,
  items: CanvasImageItem[],
  idMap: Map<string, string>,
  runtimeSnapshots: CanvasWorkflowRuntimeNodeSnapshot[]
) => {
  if (runtimeSnapshots.length === 0) return items;
  const snapshotByTemplateId = new Map(runtimeSnapshots.map(snapshot => [snapshot.templateId, snapshot]));
  return items.map(item => {
    const templateEntry = Array.from(idMap.entries()).find(([, runtimeId]) => runtimeId === item.id);
    const templateId = templateEntry?.[0];
    if (!templateId) return item;
    const snapshot = snapshotByTemplateId.get(templateId);
    if (!snapshot) return item;
    const templateNode = workflow.nodes.find(node => node.id === templateId);
    return {
      ...item,
      item: {
        ...item.item,
        content: snapshot.item?.content ?? item.item.content,
        name: snapshot.item?.name ?? item.item.name,
        remark: snapshot.item?.remark ?? item.item.remark,
        remarks: snapshot.item?.remarks ?? item.item.remarks,
      },
      ai: item.ai && snapshot.ai
        ? {
          ...item.ai,
          prompt: snapshot.ai.prompt ?? item.ai.prompt,
          status: snapshot.ai.status || item.ai.status,
          error: snapshot.ai.error,
          generatedAt: snapshot.ai.generatedAt,
          imageClientRequestId: snapshot.ai.imageClientRequestId,
          outputs: cloneDrawerValue(snapshot.ai.outputs || []),
          aspectRatio: templateNode?.ai?.aspectRatio || item.ai.aspectRatio,
          outputFormat: templateNode?.ai?.outputFormat || item.ai.outputFormat,
          count: templateNode?.ai?.count || item.ai.count,
        }
        : item.ai,
    };
  });
};

export const getComparableCanvasWorkflowTemplate = (workflow: CanvasWorkflowTemplate) => ({
  userInput: normalizeCanvasWorkflowUserInput(workflow.userInput),
  nodes: workflow.nodes
    .map(node => ({
      id: node.id,
      x: Math.round(node.x),
      y: Math.round(node.y),
      width: Math.round(node.width),
      height: Math.round(node.height),
      item: {
        type: node.item.type,
        content: node.item.content || '',
        name: node.item.name || '',
        remark: node.item.remark || '',
        url: isReplaceableInternalImageSlot(node) ? '' : node.item.url || '',
        path: isReplaceableInternalImageSlot(node) ? '' : node.item.path || '',
      },
      inputs: [...(node.inputs || [])].sort(),
      fixedInput: !!node.fixedInput,
      textMode: node.textMode || '',
      contextRouting: node.contextRouting || '',
      acceptsExternalInputs: !!node.acceptsExternalInputs,
      externalInputTypes: [...(node.externalInputTypes || [])].sort(),
      outputType: node.outputType || '',
      bridgeType: node.bridgeType || '',
      internalSlot: node.internalSlot
        ? cloneDrawerValue(node.internalSlot)
        : null,
      ai: node.ai
        ? {
          type: node.ai.type,
          provider: node.ai.provider,
          providerChannelId: node.ai.providerChannelId || '',
          credentialSource: node.ai.credentialSource || '',
          providerCandidates: (node.ai.providerCandidates || []).map(candidate => ({
            source: candidate.source,
            provider: candidate.provider,
            model: candidate.model,
            canonicalModelId: candidate.canonicalModelId || '',
            providerChannelId: candidate.providerChannelId || '',
          })),
          model: node.ai.model,
          prompt: node.ai.prompt || '',
          presetId: node.ai.presetId || '',
          presetLabel: node.ai.presetLabel || '',
          presetPrompt: node.ai.presetPrompt || '',
          aspectRatio: node.ai.aspectRatio || '',
          targetSize: node.ai.targetSize || '',
          resolution: node.ai.resolution || '',
          outputFormat: node.ai.outputFormat || '',
          count: node.ai.count || 1,
          duration: node.ai.duration || 0,
          videoInputMode: node.ai.videoInputMode || '',
        }
        : null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id)),
});

export const hasCanvasWorkflowTemplateChanged = (
  currentWorkflow: CanvasWorkflowTemplate,
  originalWorkflow: CanvasWorkflowTemplate
) => (
  JSON.stringify(getComparableCanvasWorkflowTemplate(currentWorkflow)) !==
  JSON.stringify(getComparableCanvasWorkflowTemplate(originalWorkflow))
);

export const createCanvasWorkflowModuleOutputsFromExpandedGroup = (
  moduleNode: CanvasImageItem,
  workflow: CanvasWorkflowTemplate,
  groupItems: CanvasImageItem[],
  idMap: Map<string, string>
) => {
  const drafts = createCanvasWorkflowOutputDrafts(moduleNode, workflow);
  const slots = getCanvasWorkflowOutputSlotTemplates(workflow);
  return drafts.map((draft, index) => {
    const slot = slots[index];
    const canvasId = slot ? idMap.get(slot.node.id) : '';
    const source = canvasId ? groupItems.find(item => item.id === canvasId) : null;
    const output = source?.ai?.outputs?.[slot?.index || 0];
    return output
      ? { ...draft, ...cloneDrawerValue(output), id: draft.id, name: draft.name }
      : draft;
  });
};

export const sortCanvasWorkflowRuntimeNodeIds = (sourceItems: CanvasImageItem[]) => {
  const itemsById = new Map(sourceItems.map(item => [item.id, item]));
  const runnableIds = sourceItems
    .filter(item => isCanvasWorkflowGeneratorType(item.ai?.type) || (isCanvasAgentTextTarget(item) && (item.inputs || []).length > 0))
    .map(item => item.id);
  const nodeSet = new Set(runnableIds);
  const indegree = new Map(runnableIds.map(id => [id, 0]));
  const children = new Map<string, string[]>();

  runnableIds.forEach(targetId => {
    const target = itemsById.get(targetId);
    (target?.inputs || []).forEach(inputId => {
      const source = itemsById.get(inputId);
      if (!source || !nodeSet.has(inputId)) return;
      indegree.set(targetId, (indegree.get(targetId) || 0) + 1);
      children.set(inputId, [...(children.get(inputId) || []), targetId]);
    });
  });

  const byCanvasPosition = (a: string, b: string) => {
    const itemA = itemsById.get(a);
    const itemB = itemsById.get(b);
    return (itemA?.x || 0) - (itemB?.x || 0) || (itemA?.y || 0) - (itemB?.y || 0);
  };
  const queue = runnableIds.filter(id => (indegree.get(id) || 0) === 0).sort(byCanvasPosition);
  const order: string[] = [];

  while (queue.length > 0) {
    const id = queue.shift();
    if (!id) break;
    order.push(id);
    (children.get(id) || []).forEach(childId => {
      const nextDegree = (indegree.get(childId) || 0) - 1;
      indegree.set(childId, nextDegree);
      if (nextDegree === 0) {
        queue.push(childId);
        queue.sort(byCanvasPosition);
      }
    });
  }

  if (order.length < runnableIds.length) {
    const ordered = new Set(order);
    order.push(...runnableIds.filter(id => !ordered.has(id)).sort(byCanvasPosition));
  }
  return order;
};

export const getCanvasExpandedWorkflowDownstreamGeneratorIds = (
  sourceId: string,
  groupItems: CanvasImageItem[]
) => {
  const groupIds = new Set(groupItems.map(item => item.id));
  const children = new Map<string, string[]>();
  groupItems.forEach(item => {
    (item.inputs || []).forEach(inputId => {
      if (!groupIds.has(inputId)) return;
      children.set(inputId, [...(children.get(inputId) || []), item.id]);
    });
  });

  const reachable = new Set<string>([sourceId]);
  const queue = [sourceId];
  while (queue.length > 0) {
    const currentId = queue.shift();
    if (!currentId) break;
    (children.get(currentId) || []).forEach(childId => {
      if (reachable.has(childId)) return;
      reachable.add(childId);
      queue.push(childId);
    });
  }

  const order = sortCanvasWorkflowRuntimeNodeIds(groupItems);
  const orderedReachable = order.filter(id => reachable.has(id));
  return orderedReachable.includes(sourceId)
    ? orderedReachable
    : [sourceId, ...orderedReachable];
};
