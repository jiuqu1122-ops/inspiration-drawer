import {
  getCanvasWorkflowOutputLabel,
  getCanvasWorkflowOutputSlotTemplates,
} from '../../../utils/canvasWorkflowRuntime';
import type { CanvasWorkflowNodeTemplate, CanvasWorkflowTemplate } from '../../canvasTemplates';

export type ChatWorkflowOutputMode = 'all' | 'final';

export type ChatWorkflowOutputSelector = {
  ordinal: string;
  nodeId: string;
  nodeOutputIndex: number;
  label: string;
};

/** Selectable image slots in the Canvas template preview's order. */
export function listChatWorkflowOutputSelectors(
  workflow: CanvasWorkflowTemplate,
  mode: ChatWorkflowOutputMode = 'all',
): ChatWorkflowOutputSelector[] {
  const nodeIds = new Set(workflow.nodes.map(node => node.id));
  return getCanvasWorkflowOutputSlotTemplates(workflow, mode).flatMap(({ node, index }, previewIndex) => {
    if (node.ai?.type !== 'image-generator') return [];
    const ordinal = String(previewIndex + 1).padStart(2, '0');
    // An exact step ID takes precedence when it spells the same selector.
    if (nodeIds.has(ordinal) && node.id !== ordinal) return [];
    return [{
      ordinal,
      nodeId: node.id,
      nodeOutputIndex: index,
      label: getCanvasWorkflowOutputLabel(node),
    }];
  });
}

/** Retain whole steps and their upstream inputs, in the original template order. */
export function selectChatWorkflowOutputs(
  workflow: CanvasWorkflowTemplate,
  keepImageOutputs: unknown,
  mode: ChatWorkflowOutputMode = 'all',
): { outputNodeIds: string[]; nodes: CanvasWorkflowNodeTemplate[] } {
  if (!Array.isArray(keepImageOutputs)) throw new Error('保留的生图输出必须是步骤 ID 或预览序号的数组。');
  if (!keepImageOutputs.length) throw new Error('请至少选择一个生图输出。');

  const nodesById = new Map(workflow.nodes.map(node => [node.id, node]));
  if (nodesById.size !== workflow.nodes.length) throw new Error('工作流存在重复的步骤 ID。');

  const byOrdinal = new Map(listChatWorkflowOutputSelectors(workflow, mode)
    .map(slot => [slot.ordinal, slot.nodeId]));
  const selectedIds = new Set<string>();
  for (const selector of keepImageOutputs) {
    if (typeof selector !== 'string' || !selector.trim()) throw new Error('生图输出选择必须是非空字符串。');
    const value = selector.trim();
    const node = nodesById.get(value);
    if (node) {
      if (node.ai?.type !== 'image-generator') throw new Error(`步骤「${value}」不是生图输出。`);
      selectedIds.add(node.id);
      continue;
    }
    if (!/^\d+$/u.test(value)) throw new Error(`未找到步骤「${value}」。`);
    const nodeId = byOrdinal.get(String(Number(value)).padStart(2, '0'));
    if (nodeId === undefined) throw new Error(`预览序号「${value}」没有对应的生图输出。`);
    selectedIds.add(nodeId);
  }

  const selectedNodes = workflow.nodes.filter(node => selectedIds.has(node.id));
  const retainedIds = new Set(selectedIds);
  const pendingNodes = [...selectedNodes];
  for (let index = 0; index < pendingNodes.length; index += 1) {
    const node = pendingNodes[index];
    for (const inputId of node.inputs ?? []) {
      if (retainedIds.has(inputId)) continue;
      const input = nodesById.get(inputId);
      if (!input) throw new Error(`步骤「${node.id}」依赖缺失的步骤「${inputId}」。`);
      retainedIds.add(inputId);
      pendingNodes.push(input);
    }
  }

  return {
    outputNodeIds: selectedNodes.map(node => node.id),
    nodes: workflow.nodes.filter(node => retainedIds.has(node.id)),
  };
}
