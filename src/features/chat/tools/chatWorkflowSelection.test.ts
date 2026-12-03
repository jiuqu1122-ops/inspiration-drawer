import { describe, expect, it } from 'vitest';
import { getCanvasAiOutputPreviewSlots } from '../../../utils/canvasWorkflowRuntime';
import { CANVAS_WORKFLOW_MAX_OUTPUT_SLOTS } from '../../canvasAiNodeLayout';
import type { CanvasImageItem } from '../../canvasModel';
import {
  PRODUCT_DETAILS_FIVE_IMAGES_BUILT_IN_WORKFLOW,
  type CanvasWorkflowNodeTemplate,
  type CanvasWorkflowTemplate,
} from '../../canvasTemplates';
import {
  listChatWorkflowOutputSelectors,
  selectChatWorkflowOutputs,
  type ChatWorkflowOutputMode,
} from './chatWorkflowSelection';

const step = (id: string, patch: Partial<CanvasWorkflowNodeTemplate> = {}): CanvasWorkflowNodeTemplate => ({
  id,
  x: 0,
  y: 0,
  width: 240,
  height: 180,
  item: { name: id, type: 'text', content: id },
  ...patch,
});

const makeWorkflow = (): CanvasWorkflowTemplate => ({
  id: 'renders',
  label: 'Renders',
  hint: '',
  nodes: [
    step('plan', { textMode: 'agent', inputs: ['reference'] }),
    step('render-a', { x: 900, inputs: ['plan'], ai: { type: 'image-generator', count: 2 } }),
    step('video', { ai: { type: 'video-generator' } }),
    step('render-b', { x: 100, inputs: ['render-a', 'brief'], ai: { type: 'image-generator' } }),
    step('unused', { ai: { type: 'image-generator' } }),
    step('brief', { inputs: ['plan', 'reference'] }),
    step('reference', { item: { type: 'image', content: '' }, fixedInput: true }),
  ],
});

const previewModule = (workflow: CanvasWorkflowTemplate, mode: ChatWorkflowOutputMode = 'all'): CanvasImageItem => ({
  id: `module-${mode}`,
  x: 0,
  y: 0,
  width: 240,
  height: 180,
  item: { id: 'module', type: 'text', content: '', createdAt: 0 },
  ai: { type: 'workflow', workflow, workflowOutputMode: mode },
});

describe('Canvas workflow preview ordinals', () => {
  it.each([
    { mode: 'all', expected: [['01', 'render-a', 0], ['02', 'render-a', 1], ['04', 'render-b', 0], ['05', 'unused', 0]] },
    { mode: 'final', expected: [['02', 'render-b', 0], ['03', 'unused', 0]] },
  ] as const)('matches Canvas in $mode mode', ({ mode, expected }) => {
    const workflow = makeWorkflow();
    const canvasItem = previewModule(workflow, mode);
    const previews = getCanvasAiOutputPreviewSlots(canvasItem);
    const selectors = listChatWorkflowOutputSelectors(workflow, mode);

    expect(selectors.map(({ ordinal, nodeId, nodeOutputIndex }) => [ordinal, nodeId, nodeOutputIndex]))
      .toEqual(expected);
    for (const { ordinal, nodeId, nodeOutputIndex, label } of selectors) {
      expect(previews[Number(ordinal) - 1]).toMatchObject({
        id: `${canvasItem.id}_workflow_${mode}_output_${nodeId}_${nodeOutputIndex}`,
        nodeId,
        nodeLabel: label,
      });
    }
  });

  it('keeps built-in card labels separate from slot positions after pruning', () => {
    const workflow = PRODUCT_DETAILS_FIVE_IMAGES_BUILT_IN_WORKFLOW;
    const originalSelectors = listChatWorkflowOutputSelectors(workflow);
    expect(originalSelectors[0]).toMatchObject({ ordinal: '01', nodeId: 'hero_main', label: '01 超高氛围主图' });
    expect(originalSelectors[3]).toMatchObject({ ordinal: '04', nodeId: 'exploded_view', label: '04 爆炸结构图' });

    const { outputNodeIds, nodes } = selectChatWorkflowOutputs(workflow, ['01', '04']);
    const pruned = { ...workflow, builtin: false, nodes };
    const previews = getCanvasAiOutputPreviewSlots(previewModule(pruned));

    expect(outputNodeIds).toEqual(['hero_main', 'exploded_view']);
    expect(previews[1]).toMatchObject({ nodeId: 'exploded_view', nodeLabel: '04 爆炸结构图' });
    expect(listChatWorkflowOutputSelectors(pruned)[1])
      .toMatchObject({ ordinal: '02', nodeId: 'exploded_view', label: '04 爆炸结构图' });
  });

  it('uses the Canvas preview slot limit and still accepts an off-preview step ID', () => {
    const workflow = makeWorkflow();
    workflow.nodes[1].ai!.count = CANVAS_WORKFLOW_MAX_OUTPUT_SLOTS;
    const selectors = listChatWorkflowOutputSelectors(workflow);

    expect(selectors).toHaveLength(CANVAS_WORKFLOW_MAX_OUTPUT_SLOTS);
    expect(selectors.every(slot => slot.nodeId === 'render-a')).toBe(true);
    expect(() => selectChatWorkflowOutputs(workflow, [String(CANVAS_WORKFLOW_MAX_OUTPUT_SLOTS + 1)]))
      .toThrow('没有对应的生图输出');
    expect(selectChatWorkflowOutputs(workflow, ['render-b']).outputNodeIds).toEqual(['render-b']);
  });
});

describe('retaining workflow image outputs', () => {
  it('accepts 01 and 04 and preserves their shared transitive inputs in template order', () => {
    const workflow = makeWorkflow();
    const original = structuredClone(workflow);
    const selection = selectChatWorkflowOutputs(workflow, ['04', '01', '02', 'render-b']);

    expect(selection.outputNodeIds).toEqual(['render-a', 'render-b']);
    expect(selection.nodes).toEqual(original.nodes.filter(node => node.id !== 'video' && node.id !== 'unused'));
    expect(workflow).toEqual(original);
  });

  it('keeps a generated image dependency when selecting its downstream final output', () => {
    const selection = selectChatWorkflowOutputs(makeWorkflow(), ['02'], 'final');

    expect(selection.outputNodeIds).toEqual(['render-b']);
    expect(selection.nodes.map(node => node.id)).toEqual(['plan', 'render-a', 'render-b', 'brief', 'reference']);
    expect(selection.nodes.find(node => node.id === 'render-a')?.ai?.count).toBe(2);
  });

  it('selects the owning step when only its second image slot is requested', () => {
    const workflow = makeWorkflow();
    const selection = selectChatWorkflowOutputs(workflow, ['02']);

    expect(listChatWorkflowOutputSelectors(workflow)[1])
      .toMatchObject({ ordinal: '02', nodeId: 'render-a', nodeOutputIndex: 1 });
    expect(selection.outputNodeIds).toEqual(['render-a']);
    expect(selection.nodes.map(node => node.id)).toEqual(['plan', 'render-a', 'reference']);
    expect(selection.nodes.find(node => node.id === 'render-a')?.ai?.count).toBe(2);
  });

  it('preserves exact IDs that happen to look like ordinals', () => {
    const workflow = makeWorkflow();
    workflow.nodes[4].id = '01';

    expect(selectChatWorkflowOutputs(workflow, ['01']).outputNodeIds).toEqual(['01']);
    expect(listChatWorkflowOutputSelectors(workflow).map(slot => slot.ordinal)).toEqual(['02', '04', '05']);
  });

  it.each([
    [[], '至少选择一个'],
    ['01', '必须是步骤 ID 或预览序号的数组'],
    [[1], '必须是非空字符串'],
    [['render-a', 'missing'], '未找到步骤'],
    [['plan'], '不是生图输出'],
    [['reference'], '不是生图输出'],
    [['03'], '没有对应的生图输出'],
  ])('rejects invalid selections (%j)', (selection, error) => {
    expect(() => selectChatWorkflowOutputs(makeWorkflow(), selection)).toThrow(error);
  });

  it('reports a missing upstream dependency', () => {
    const workflow = makeWorkflow();
    workflow.nodes[0].inputs = ['missing-reference'];

    expect(() => selectChatWorkflowOutputs(workflow, ['04'])).toThrow('步骤「plan」依赖缺失的步骤「missing-reference」');
  });
});
