import { describe, expect, it } from 'vitest';
import { canvasAiGroupedModelChoiceValue } from '../../utils/canvasAiConfig';
import { getCanvasWorkflowTemplateFromNode } from '../../utils/canvasItemSelectors';
import { sanitizeCanvasPersistedState } from '../../utils/canvasSerialization';
import { applyCanvasWorkflowRuntimeSnapshots } from '../../utils/canvasWorkflowRuntime';
import type { CanvasAiModelCandidate, CanvasImageItem } from '../canvasModel';
import { PRODUCT_DETAILS_FIVE_IMAGES_BUILT_IN_WORKFLOW, type CanvasWorkflowTemplate } from '../canvasTemplates';
import { getWorkflowImageSettings, workflowImageNodes, workflowOutputRatioLabel } from './canvasWorkflowImageSettings';
import { instantiateCanvasWorkflowTemplateItemsImpl } from './controllers/canvasInputActions';
import { updateCanvasWorkflowModuleNodesForTemplateImpl } from './controllers/canvasWorkflowEditorActions';

const modelOption = (model: string, resolutions: string[], dimensions = false) => {
  const route: CanvasAiModelCandidate = {
    source: 'wallet', provider: 'custom', providerChannelId: model + '-route', model, canonicalModelId: model,
    modelCapabilities: { resolutions, defaultResolution: '2K', aspectRatios: ['1:1', '16:9', '3:4'],
      ...(dimensions && { aspectRatiosByResolution: { '2k': ['2048x2048', '2048x1152', '1536x2048'],
        '4k': ['2880x2880', '3840x2160', '2400x3200'] } }) },
  };
  return { value: canvasAiGroupedModelChoiceValue('wallet', route, [route]), label: model };
};
const options = [modelOption('wide', ['1K', '2K', '4K'], true), modelOption('small', ['1K', '2K'])];
const base = { x: 0, y: 0, width: 300, height: 240, item: { type: 'text' as const, content: 'keep' } };
const workflow: CanvasWorkflowTemplate = {
  id: 'saved', label: 'Test', hint: '', nodes: [
    { ...base, id: 'agent', textMode: 'agent' },
    { ...base, id: 'a', inputs: ['agent'], ai: { type: 'image-generator', provider: 'custom',
      model: 'wide', resolution: '4K', aspectRatio: '3840x2160', presetPrompt: 'first', count: 2 } },
    { ...base, id: 'b', inputs: ['a'], ai: { type: 'image-generator', provider: 'custom',
      model: 'small', resolution: '1K', aspectRatio: '3:4', presetPrompt: 'second' } },
    { ...base, id: 'clip', ai: { type: 'video-generator', model: 'movie' } },
  ],
};
const item = (template: CanvasWorkflowTemplate): CanvasImageItem => ({
  ...base, id: 'module', item: { ...base.item, id: 'asset', createdAt: 1 },
  ai: { type: 'workflow', workflow: template, presetId: template.id, outputs: [{ id: 'old', status: 'success', path: 'old.png' }] },
});

describe('collapsed workflow image controls', () => {
  it('limits bulk choices to compatible options and preserves individual ratios and non-image steps', () => {
    const settings = getWorkflowImageSettings(workflow, options)!;
    expect(settings.model.value).toBe('');
    expect(settings.resolution.options.map(option => option.value)).toEqual(['1K', '2K']);
    expect(settings.change('resolution', '4K')).toBe(workflow);
    expect(settings.change('model', 'unavailable')).toBe(workflow);
    const next = settings.change('resolution', '2K');
    expect(next.nodes[0]).toBe(workflow.nodes[0]);
    expect(next.nodes[3]).toBe(workflow.nodes[3]);
    expect(next.nodes[1]).toMatchObject({ inputs: ['agent'], ai: { model: 'wide', resolution: '2K',
      aspectRatio: '2048x1152', presetPrompt: 'first', count: 2 } });
    expect(next.nodes[2].ai).toMatchObject({ model: 'small', resolution: '2K', aspectRatio: '3:4' });
    expect(workflow.nodes[1].ai?.resolution).toBe('4K');
    const sameRatio = getWorkflowImageSettings(next, options)!.change('aspectRatio', '3:4');
    expect(sameRatio.nodes[1].ai?.aspectRatio).toBe('1536x2048');
    expect(sameRatio.nodes[2]).toBe(next.nodes[2]);
    expect(workflowOutputRatioLabel(sameRatio, false)).toBe('多种比例');
    expect(workflowOutputRatioLabel({ ...sameRatio, nodes: workflowImageNodes(sameRatio) }, false)).toBe('3:4');
  });

  it('updates a single branch, replaces stale routing, and survives rename, persistence and expansion', () => {
    const next = getWorkflowImageSettings(workflow, options, 'a')!.change('model', options[1].value);
    expect(next.nodes[1].ai).toMatchObject({ model: 'small', provider: 'custom', providerChannelId: 'small-route',
      credentialSource: 'wallet', resolution: '2K', aspectRatio: '16:9' });
    expect(next.nodes[2]).toBe(workflow.nodes[2]);
    let items = [item(next)];
    updateCanvasWorkflowModuleNodesForTemplateImpl({ updateCanvasItemsImmediate: update => (items = update(items)) },
      { ...workflow, label: 'Updated' }, false);
    const saved = sanitizeCanvasPersistedState({ items: JSON.parse(JSON.stringify(items)) }).items[0];
    expect(saved.ai?.outputs?.[0].path).toBe('old.png');
    const restored = getCanvasWorkflowTemplateFromNode(saved)!;
    expect(restored.label).toBe('Updated');
    let n = 0;
    const expanded = instantiateCanvasWorkflowTemplateItemsImpl({
      canvasAiProvider: 'new-api', createAssetId: () => `zero-1-2-3-${n++}`, makeCanvasNodeId: seed => 'copy-' + seed,
    }, restored, { x: 100, y: 100 });
    const runtime = applyCanvasWorkflowRuntimeSnapshots(restored, expanded.items, expanded.idMap,
      [{ templateId: 'a', ai: { outputs: [{ id: 'previous', path: 'previous.png', status: 'success' }] } }]);
    const a = runtime.find(node => node.id === expanded.idMap.get('a'))!;
    expect(a.ai).toMatchObject({ model: 'small', aspectRatio: '16:9', resolution: '2K',
      outputs: [{ id: 'previous', path: 'previous.png' }], providerCandidates: [{ canonicalModelId: 'small' }] });
    expect(a.inputs).toContain(expanded.idMap.get('agent'));
  });

  it('detaches only the edited built-in instance and ignores non-image workflows and missing targets', () => {
    const builtIn = PRODUCT_DETAILS_FIVE_IMAGES_BUILT_IN_WORKFLOW;
    const original = JSON.stringify(builtIn);
    const copy = getWorkflowImageSettings(builtIn, options)!.change('model', options[0].value);
    const restored = getCanvasWorkflowTemplateFromNode(item(copy))!;
    expect(workflowImageNodes(restored).map(node => node.ai.model)).toEqual(Array(5).fill('wide'));
    expect(JSON.stringify(builtIn)).toEqual(original);
    expect(getWorkflowImageSettings({ ...workflow, nodes: [workflow.nodes[0], workflow.nodes[3]] }, options)).toBeNull();
    expect(getWorkflowImageSettings(workflow, options, 'removed')).toBeNull();
  });
});
