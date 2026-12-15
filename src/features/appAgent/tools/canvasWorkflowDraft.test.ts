import { describe, expect, it, vi } from 'vitest';
import { convertWorkflowDraftToDefinition } from '../kernel/appAgentKernel';
import type { WorkflowRecipeDraft } from '../workflows/workflowRecipeTypes';
import { scopedWorkflowDraft } from '../workflows/workflowToolDraft';
import { executeCanvasWorkflowTool } from './canvasWorkflowToolActions';

function harness(scope?: string, drafts = new Map<string, WorkflowRecipeDraft>(), snapshot?: string[]) {
  const activeWorkflowDraftRef = scope ? scopedWorkflowDraft(drafts, scope) : { current: null as WorkflowRecipeDraft | null };
  const images = ['original', 'other'].map(id => ({ id, item: { type: 'image', url: id + '.jpg' } }));
  const selection: string[] = [];
  const resolveInputs = vi.fn(async (_workflow: unknown, inputIds: string[]) => ({ inputIds, resolution: {}, createdNodeIds: [] }));
  const verifyCanvasTarget = vi.fn();
  const execution = { workflowDraftScope: scope, verifyCanvasTarget };
  const append = vi.fn(() => 1);
  const save = vi.fn();
  const run = vi.fn();
  const context = {
    canvasAiProvider: 'new-api',
    activeWorkflowDraftRef, canvasItemsRef: { current: images }, isCanvasModeRef: { current: true },
    hasSelectionSnapshot: snapshot !== undefined, snapshotSelectedIds: snapshot ?? [], snapshotSurface: 'canvas',
    collectAgentBoundNodeIds: () => [], getExistingCanvasIds: (ids: string[]) => ids.filter(id => images.some(item => item.id === id)),
    executionUserRequest: '制作工作流', showToast: vi.fn(),
    getSelectedCanvasAiInputIds: () => [...selection], uniqueAgentIds: (ids: string[]) => [...new Set(ids)],
    resolveAgentWorkflowInputIds: resolveInputs, getCanvasItemsBounds: () => null,
    getCanvasDropPosition: () => ({ x: 0, y: 0 }), buildCanvasWorkflowModuleNode: () => ({ id: 'saved-node' }),
    appendCanvasItems: append, updateCanvasSelection: vi.fn(), setCustomCanvasWorkflows: save,
    generateCanvasWorkflowModuleNode: run,
  } as unknown as Parameters<typeof executeCanvasWorkflowTool>[0];
  return {
    context,
    createSteps: (steps: unknown) => executeCanvasWorkflowTool(context, 'canvas_create_workflow', { label: '绘图', steps }, execution),
    create: (workflowDraft: unknown, languagePolicy?: unknown, bindings: Record<string, unknown> = {}) =>
      executeCanvasWorkflowTool(context, 'canvas_create_workflow_draft', { workflowDraft, languagePolicy, ...bindings }, execution),
    update: (args: Record<string, unknown>) => executeCanvasWorkflowTool(context, 'canvas_update_workflow_draft', args, execution),
    current: () => activeWorkflowDraftRef.current,
    commit: (workflowDefinition: unknown) => executeCanvasWorkflowTool(context, 'canvas_create_workflow', { workflowDefinition }, undefined),
    append, save, run, images, selection, resolveInputs, verifyCanvasTarget,
  };
}

const row = { id: 'front', title: '正面', prompt: '保留材质' };
const saveAction = { action: 'save_draft_as_workflow' };

describe('workflow drafts in chat', () => {
  it('preserves a broken draft for a targeted repair and commits only the corrected graph', async () => {
    const h = harness('chat');
    await h.create({ outputs: [row, { ...row, id: 'side', inputRoles: ['absent'] }] });
    const original = h.current();
    await expect(h.update(saveAction)).rejects.toThrow(/side.*absent/);
    await expect(h.update({ action: 'update_output_prompt', outputId: 'other', outputSpec: { prompt: '修复' } })).rejects.toThrow(/other/);
    expect(h.current()).toBe(original);
    expect(h.resolveInputs).not.toHaveBeenCalled();
    expect(h.append).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    await h.update({ action: 'update_output_prompt', outputId: 'side', outputSpec: { inputRoles: ['front'] } });
    await h.update(saveAction);
    expect(h.resolveInputs.mock.calls[0][0]).toMatchObject({
      nodes: expect.arrayContaining([expect.objectContaining({ id: 'side', inputs: ['product_reference_image', 'front'] })]),
    });
    expect(h.append).toHaveBeenCalledOnce();
    expect(h.save).toHaveBeenCalledOnce();
    expect(h.run).not.toHaveBeenCalled();
  });
  it('blocks a cycle before writing, keeps the draft, then accepts the repaired dependency', async () => {
    const h = harness('chat');
    await h.create({ outputs: [{ ...row, inputRoles: ['side'] }, { ...row, id: 'side', inputRoles: ['front'] }] });
    await expect(h.update(saveAction)).rejects.toThrow(/cycle/);
    expect(h.save).not.toHaveBeenCalled();
    expect(h.append).not.toHaveBeenCalled();
    await h.update({ action: 'update_output_prompt', outputId: 'front', outputSpec: { inputRoles: [] } });
    await h.update(saveAction);
    expect(h.append).toHaveBeenCalledOnce();
    expect(h.save).toHaveBeenCalledOnce();
  });
  it.each([
    { scope: undefined, snapshot: undefined, expected: ['original'] },
    { scope: 'chat', snapshot: ['original'], expected: ['original'] },
    { scope: 'chat', snapshot: undefined, expected: [] },
  ])('pins references at creation, ignoring later selection changes (%#)', async ({ scope, snapshot, expected }) => {
    const h = harness(scope, undefined, snapshot);
    h.selection.push(snapshot ? 'other' : 'original');
    await h.create({ outputs: [row] });
    h.selection[0] = 'other';
    await h.update({ action: 'set_language', languagePolicy: { imageTextLanguage: 'en' } });
    await expect(h.update(saveAction)).resolves.toMatchObject({ inputs: expected, executed: false });
    expect(h.resolveInputs).toHaveBeenCalledWith(expect.any(Object), expected, {
      allowMissingRequired: true, useImplicitInputs: false, allowRecentCanvasFallback: false,
    });
    expect(h.run).not.toHaveBeenCalled();
  });
  it('isolates drafts by conversation and canvas and rejects a stale draft ID', async () => {
    const drafts = new Map<string, WorkflowRecipeDraft>();
    const a = harness('["a","canvas"]', drafts);
    const b = harness('["b","canvas"]', drafts);
    const other = harness('["a","other"]', drafts);
    await a.create({ name: '甲', outputs: [row] });
    await expect(b.update(saveAction)).rejects.toThrow(/没有激活/);
    await expect(other.update(saveAction)).rejects.toThrow(/没有激活/);
    await b.create({ name: '乙', outputs: [row] });
    const draft = b.current();
    await expect(b.update({ ...saveAction, draftId: a.current()!.id })).rejects.toThrow(/已切换/);
    expect(b.current()).toBe(draft);
    expect(b.append).not.toHaveBeenCalled();
    const resumed = harness('["a","canvas"]', drafts);
    await expect(resumed.update({ ...saveAction, draftId: a.current()!.id })).resolves.toMatchObject({ nodeId: 'saved-node' });
    expect(a.current()).toBeNull();
    expect(b.current()).toBe(draft);
    expect(drafts.size).toBe(1);
  });
  it('rejects invalid reference IDs and never substitutes another selection for a missing image', async () => {
    const h = harness('chat');
    await expect(h.create({ outputs: [row] }, undefined, { selectedReferenceImageNodeIds: ['missing'] })).rejects.toThrow(/参考图不可用/);
    expect(h.current()).toBeNull();
    await h.create({ outputs: [row] }, undefined, { selectedReferenceImageNodeIds: ['original'] });
    const draft = h.current();
    h.images.shift();
    h.selection.push('other');
    await expect(h.update(saveAction)).rejects.toThrow(/参考图已不可用/);
    expect(h.current()).toBe(draft);
    expect(h.resolveInputs).not.toHaveBeenCalled();
    expect(h.append).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });
  it('checks the canvas after resolving inputs and prevents two simultaneous saves of the same draft', async () => {
    const h = harness('chat');
    await h.create({ outputs: [row] });
    h.verifyCanvasTarget.mockImplementationOnce(() => { throw new Error('画布已切换'); });
    await expect(h.update(saveAction)).rejects.toThrow('画布已切换');
    expect(h.append).not.toHaveBeenCalled();
    const results = await Promise.allSettled([h.update(saveAction), h.update(saveAction)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(h.append).toHaveBeenCalledOnce();
    expect(h.save).toHaveBeenCalledOnce();
  });
  it('does not insert another module if the catalog save failed after the canvas write', async () => {
    const h = harness('chat');
    await h.create({ outputs: [row] });
    h.save.mockImplementationOnce(() => { throw new Error('保存结果不明'); });
    await expect(h.update(saveAction)).rejects.toThrow();
    await expect(h.update(saveAction)).rejects.toThrow();
    expect(h.append).toHaveBeenCalledOnce();
    expect(h.save).toHaveBeenCalledOnce();
    expect(h.run).not.toHaveBeenCalled();
  });
  it('edits, compiles and explicitly saves once without a panel or automatic execution', async () => {
    const h = harness();
    const created = await h.create({ name: '测试', outputs: [row] });
    expect(created).toMatchObject({ workflowDraft: { outputs: [row] }, outputCount: 1 });
    expect(h.current()?.languagePolicy.imageTextLanguage).toBe('zh-CN');
    await h.update({ action: 'add_output', outputSpec: { title: '侧面', prompt: '参考正面', inputRoles: ['front'] } });
    const definition = convertWorkflowDraftToDefinition(h.current()!, [], '', 'workflow_module');
    expect(definition.steps.map(step => step.title)).toEqual(expect.arrayContaining(['正面', '侧面']));
    expect(h.save).not.toHaveBeenCalled();
    expect(h.append).not.toHaveBeenCalled();
    const args = { action: 'save_draft_as_workflow' };
    await expect(h.update({ ...args, expectedDraftVersion: 1 })).rejects.toThrow(/version conflict/);
    await expect(h.update(args)).resolves.toMatchObject({ workflowId: expect.any(String), nodeId: 'saved-node' });
    expect(h.current()).toBeNull();
    await expect(h.update(args)).rejects.toThrow(/没有激活/);
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.append).toHaveBeenCalledTimes(1);
    expect(h.run).not.toHaveBeenCalled();
  });
  it('does not reopen the embedded draft snapshot of a finished workflow', async () => {
    const h = harness();
    const source = harness();
    await source.create({ name: '摄影', outputs: [row] });
    const definition = convertWorkflowDraftToDefinition(source.current()!, [], '', 'workflow_module');
    await expect(h.commit({ ...definition, templateId: 'industrial-design-review',
      metadata: { ...definition.metadata, workflowDraft: source.current() } })).resolves.toMatchObject({ nodeId: 'saved-node' });
    expect(h.current()).toBeNull();
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.run).not.toHaveBeenCalled();
  });
  it.each([undefined, null, {}, [null], [{ title: {} }], [{ ...row, aspectRatio: {} }], [row, row]].map(outputs => ({ outputs })))(
    'rejects invalid outputs $outputs before publishing any draft', async ({ outputs }) => {
      const h = harness();
      await expect(h.create({ outputs })).rejects.toThrow(/outputs/);
      expect(h.current()).toBeNull();
      expect(h.save).not.toHaveBeenCalled();
      expect(h.append).not.toHaveBeenCalled();
    },
  );
  it('preserves prior state on malformed updates and preserves custom graph data without truncation', async () => {
    const h = harness();
    const outputs = Array.from({ length: 20 }, (_, i) => ({
      ...row, id: 'view-' + i, enabled: i !== 2, model: 'my-model', inputRoles: i ? ['view-0'] : [],
    }));
    await h.create({ outputs, languagePolicy: { promptLanguage: 'en' } }, { imageTextLanguage: 'bilingual' });
    const draft = h.current();
    expect(draft?.outputs[19]).toMatchObject(outputs[19]);
    expect(draft?.outputs[2].enabled).toBe(false);
    expect(draft?.languagePolicy).toMatchObject({ promptLanguage: 'en', imageTextLanguage: 'bilingual' });
    await expect(h.update({ action: 'update_output_prompt', outputId: 'view-0', outputSpec: { title: {} } })).rejects.toThrow(/outputs/);
    expect(h.current()).toBe(draft);
    expect(h.current()?.outputs[0].title).toBe('正面');
  });
});

describe('workflow graph checks before insertion', () => {
  const front = { id: 'front', type: 'image-generator', prompt: '正面' };
  const side = { ...front, id: 'side', prompt: '侧面' };
  function selectedGraph(inputs: string[]) {
    const h = harness();
    const ctx = h.context;
    ctx.canvasItemsRef.current = [
      { id: 'front' }, { id: 'source' }, { id: 'other', inputs: ['source'] },
      { id: 'destination', inputs: ['source', 'front'] },
    ] as typeof ctx.canvasItemsRef.current;
    const bounds = { x: 0, y: 0, width: 360, height: 300 };
    ctx.buildCanvasWorkflowSaveDraftFromSelection = label => ({
      label, defaultLabel: label, aiCount: 1, fixedImageCount: 0, fixedTextCount: 0,
      nodes: [{ ...bounds, id: 'front', inputs, item: { type: 'text', content: '正面' },
        ai: { type: 'image-generator', prompt: '正面', aspectRatio: '1:1', outputFormat: 'png', count: 1 } }],
      bounds, externalInputIds: [], selectedItemIds: ['front', 'no-longer-present'],
    });
    ctx.pushCanvasUndoSnapshot = vi.fn();
    ctx.updateCanvasItemsImmediate = updater => (ctx.canvasItemsRef.current = updater(ctx.canvasItemsRef.current));
    return h;
  }
  it('reports only actual removed and rewired nodes when sealing a selection', async () => {
    const h = selectedGraph([]);
    await expect(h.createSteps([])).resolves.toMatchObject({
      nodeId: 'saved-node', createdNodeIds: ['saved-node'], sealedSelectedNodes: 1,
      removedIds: ['front'], updatedNodeIds: ['destination'],
    });
    expect(h.context.canvasItemsRef.current.find(item => item.id === 'destination')?.inputs).toEqual(['source', 'saved-node']);
    expect(h.save).toHaveBeenCalledOnce();
  });
  it('leaves the selection and catalog unchanged when the sealed graph would be invalid', async () => {
    const h = selectedGraph(['front']);
    const snapshot = h.context.canvasItemsRef.current;
    await expect(h.createSteps([])).rejects.toThrow(/cycle/);
    expect(h.context.canvasItemsRef.current).toBe(snapshot);
    expect(h.context.pushCanvasUndoSnapshot).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });
  it.each([
    { steps: [front, { ...side, inputStepIds: ['front', 'missing'] }], issue: /missing/ },
    { steps: [front, { ...side, inputStepIds: ['side'] }], issue: /cycle/ },
    { steps: [{ ...front, inputStepIds: ['side'] }, { ...side, inputStepIds: ['front'] }], issue: /cycle/ },
    { steps: [front, { ...side, inputStepIds: ['front', 'front'] }], issue: /repeats input/ },
    { steps: [front, { ...side, inputStepIds: 'front' }], issue: /inputStepIds/ },
    { steps: [front, front], issue: /重复/ },
    { steps: [null], issue: /步骤对象/ },
  ])('rejects invalid steps before changing the canvas or catalog (%#)', async ({ steps, issue }) => {
    const h = harness();
    await expect(h.createSteps(steps)).rejects.toThrow(issue);
    expect(h.resolveInputs).not.toHaveBeenCalled();
    expect(h.append).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.run).not.toHaveBeenCalled();
  });
  it('preserves explicit dependencies, implicit sequential links and legitimate fan-out', async () => {
    const h = harness();
    await h.createSteps([{ ...front, id: 'front.1' }, side, { ...side, id: 'detail', inputStepIds: ['front.1'] }]);
    expect(h.resolveInputs.mock.calls[0][0]).toMatchObject({
      nodes: [{ id: 'front1', inputs: [] }, { id: 'side', inputs: ['front1'] }, { id: 'detail', inputs: ['front1'] }],
    });
    expect(h.save).toHaveBeenCalledOnce();
    expect(h.append).toHaveBeenCalledOnce();
  });
  it('rejects a missing template dependency rather than silently substituting a reference bridge', async () => {
    const h = harness();
    const step = { id: 'hero', type: 'image_generator', prompt: '主视觉', inputStepIds: ['missing'] };
    await expect(h.commit({ templateId: 'industrial-design-review', steps: [step] })).rejects.toThrow(/hero.*missing/);
    expect(h.resolveInputs).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.append).not.toHaveBeenCalled();
  });
  it('leaves no orphan template if insertion fails and the model retries', async () => {
    const h = harness();
    h.append.mockReturnValueOnce(0);
    await expect(h.createSteps([front])).rejects.toThrow(/添加/);
    expect(h.save).not.toHaveBeenCalled();
    await h.createSteps([front]);
    expect(h.save).toHaveBeenCalledOnce();
  });
});
