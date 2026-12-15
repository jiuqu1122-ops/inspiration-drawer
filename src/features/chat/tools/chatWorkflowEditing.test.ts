import { it, expect, vi } from 'vitest';
import { createInspirationChatToolExecutor } from './inspirationChatToolExecutor';
import { normalizeCanvasWorkflowTemplate } from '../../../services/canvasTemplateStorage';
import { normalizeCanvasWorkflowUserInput } from '../../canvasWorkflowUserInput';
import { deriveWorkflow, workflowDetails } from './chatWorkflowEditing';
import type { ChatToolCall, ChatToolExecutionContext } from '../model/chatTypes';
import { ChatRuntimeHostVerification, nativeChatRuntimeVerification } from '../verification/chatRuntimeHostVerification';
import type { CanvasWorkflowTemplate } from '../../canvasTemplates';
import type { CanvasImageItem } from '../../canvasModel';
import { mergeChatUsage, walletChargeUsage } from '../runtime/walletChargeUsage';
import { createCanvasWorkflowSnapshot, createWorkflowAttachment, createWorkflowTemplateSnapshot } from '../attachments/chatWorkflowAttachments';

const source: CanvasWorkflowTemplate = { id: 'industrial', label: '工业设计效果图', hint: '参考', userInput: { enabled: true, required: true },
  nodes: Array.from({ length: 6 }, (_, i) => ({ id: 'view-' + i, x: i * 300, y: 0, width: 200, height: 200,
    item: { type: 'image', content: '展示产品' }, ai: { type: 'image-generator', prompt: '产品主视图', count: 1, aspectRatio: '16:9', outputFormat: 'jpg' } })) };
const context: ChatToolExecutionContext = { userText: '另存三张图版本', conversationId: 'c', messageId:'m', recentMessages: [], executionSource: 'desktop' };
const input = { listWorkflowDescriptors: () => [], executeExistingTool: vi.fn(), generateMedia: vi.fn(), createFile: vi.fn(), searchWeb: vi.fn() };

const editable: CanvasWorkflowTemplate = {
  ...source, userInput: { enabled: true, type: 'text', required: true, label: '设计需求', placeholder: '输入简报', acceptImages: false, acceptFiles: true },
  nodes: [
    { id: 'brief', x: -300, y: 0, width: 240, height: 180, textMode: 'agent', outputType: 'text',
      item: { type: 'text', name: '分析', content: '提炼产品特点' } },
    { ...source.nodes[0], inputs: ['brief'], outputType: 'image[]',
      ai: { ...source.nodes[0].ai, presetLabel: '主视图', count: 2, model: 'original-model', presetPrompt: '保持产品比例' } },
    { ...source.nodes[1], inputs: ['view-0', 'brief'], item: { ...source.nodes[1].item, name: '细节' } },
  ],
};

it('renames original nodes and makes the brief optional without regenerating the graph or running it', async () => {
  const original = structuredClone(editable);
  const save = vi.fn((_template: CanvasWorkflowTemplate) => 'new-module');
  const execute = createInspirationChatToolExecutor({ ...input, listWorkflowDescriptors: () => [editable], saveDerivedWorkflow: save });
  const result = await execute('derive_workflow', {
    sourceId: editable.id, label: '可选需求版', userInput: { required: false, label: '补充需求' },
    changes: [{ id: 'brief', label: '主视图' }, { targetLabel: '主视图', name: '产品正面' }],
  }, context);
  expect(result).toMatchObject({ nodeId: 'new-module', steps: 3, executed: false });
  expect(save).toHaveBeenCalledOnce();
  const variant = save.mock.calls[0][0];
  expect(variant.id).not.toBe(original.id);
  expect(variant.userInput).toEqual({ ...original.userInput, required: false, label: '补充需求' });
  const expected = structuredClone(original.nodes);
  expected[0].item.name = '主视图';
  expected[1].item.name = expected[1].ai!.presetLabel = '产品正面';
  expect(variant.nodes).toEqual(expected);
  expect(workflowDetails(variant, {}, 'all').imageOutputs.map(slot => slot.label)).toEqual(['产品正面', '产品正面', '细节']);
  const restored = normalizeCanvasWorkflowTemplate(variant);
  expect(normalizeCanvasWorkflowUserInput(restored?.userInput)).toEqual(variant.userInput);
  expect(editable).toEqual(original);
  expect(input.executeExistingTool).not.toHaveBeenCalled();
  expect(input.generateMedia).not.toHaveBeenCalled();
});

it('allows input-only changes and keeps all unmodified settings when there is no explicit input configuration', () => {
  const { variant } = deriveWorkflow({ ...editable, userInput: undefined },
    { label: '补充文件', userInput: { acceptFiles: true, placeholder: '请补充材料' } }, { outputMode: 'final' });
  expect(variant.userInput).toEqual({ ...normalizeCanvasWorkflowUserInput(undefined), acceptFiles: true, placeholder: '请补充材料' });
  expect(variant.nodes).toEqual(editable.nodes);
});

it.each([
  { preset: '旧预设', prompt: undefined, content: '旧预设', expected: '' },
  { preset: undefined, prompt: '旧预设', content: ' 旧预设 ', expected: '' },
  { preset: undefined, prompt: undefined, content: '旧预设', expected: '' },
  { preset: '旧预设', prompt: '用户补充', content: '用户补充', expected: '用户补充' },
])('replaces only the original image instruction while retaining distinct manual text (%#)', ({ preset, prompt, content, expected }) => {
  const graph = structuredClone(editable);
  const image = graph.nodes[1];
  image.item = { ...image.item, type: 'text', content };
  image.ai = { ...image.ai, prompt, presetPrompt: preset };
  const { variant } = deriveWorkflow(graph, {
    label: '新版', changes: [{ id: image.id, prompt: '新预设' }, { id: 'brief', prompt: '提炼目标受众' }],
  }, { outputMode: 'all' });
  expect(variant.userInput).toEqual(graph.userInput);
  expect(variant.nodes[0].item.content).toBe('提炼目标受众');
  expect(variant.nodes[1].item.content).toBe(expected);
  expect(variant.nodes[2]).toEqual(graph.nodes[2]);
  const restored = normalizeCanvasWorkflowTemplate(variant)!;
  expect(restored.nodes[1].ai?.presetPrompt).toBe('新预设');
  expect(restored.nodes[1].item.content).toBe(expected);
  expect(workflowDetails(restored, {}, 'all').nodes[1].presetPrompt).toBe('新预设');
  expect(image.item.content).toBe(content);
});

it.each([
  { changes: [{ id: '主视图', label: '错误 ID' }] },
  { changes: [{ id: 'brief', targetLabel: '主视图', label: '冲突' }] },
  { changes: [{ targetLabel: '主视', label: '不完整名称' }] },
  { changes: [{ id: 'brief', label: '新标题' }, { targetLabel: '分析', name: '重复' }] },
  { changes: [{ id: 'brief', name: '一', label: '二' }] },
  { changes: [{ id: 'brief', label: '  ' }] },
  { changes: [{ id: 'brief' }] },
  { changes: [{ id: 'brief', type: 'image-generator' }] },
  { changes: [{ id: 'view-1', label: '未保留' }], removeNodeIds: ['view-1'] },
  { userInput: { required: 'false' } },
  { userInput: { optional: true } },
  { userInput: { label: '  ' } },
  { userInput: { placeholder: 'x'.repeat(241) } },
  { userInput: null },
])('rejects invalid edits before saving a copy (%#)', async patch => {
  const save = vi.fn(() => 'unexpected');
  const execute = createInspirationChatToolExecutor({ ...input, listWorkflowDescriptors: () => [editable], saveDerivedWorkflow: save });
  await expect(execute('derive_workflow', { sourceId: editable.id, label: '副本', ...patch }, context)).rejects.toThrow();
  expect(save).not.toHaveBeenCalled();
});

it('requires an ID for duplicate labels even if filtering leaves only one of the matching nodes', () => {
  const graph = structuredClone(editable);
  graph.nodes[2].item.name = '主视图';
  const args = { label: '副本', keepImageOutputs: ['view-0'], changes: [{ targetLabel: '主视图', label: '正面' }] };
  expect(() => deriveWorkflow(graph, args, { outputMode: 'all' })).toThrow('不唯一');
  const { variant } = deriveWorkflow(graph, { ...args, changes: [{ id: 'view-0', label: '正面' }] }, { outputMode: 'all' });
  expect(variant.nodes.map(node => node.item.name)).toEqual(['分析', '正面']);
});

it.each([0, 180])('verifies a saved copy against the live catalog and canvas after %i existing nodes', async count => {
  const canvasId = 'canvas';
  const canvas = Array.from({ length: count }, (_, index) => ({ id: 'other-' + index } as CanvasImageItem));
  const save = vi.fn((variant: CanvasWorkflowTemplate) => {
    canvas.push({ id: 'module', item: { type: 'text', name: variant.label }, ai: { type: 'workflow', workflow: variant } } as CanvasImageItem);
    return 'module';
  });
  const appContext = vi.fn(async () => ({ canvas: { nodeCount: canvas.length, nodes: canvas.slice(0, 180) } }));
  const render = (catalog: CanvasWorkflowTemplate[], active = canvasId) => ({
    getActiveCanvasId: () => active,
    executeTool: createInspirationChatToolExecutor({ ...input,
      getActiveCanvasId: () => active, getCanvasItems: () => canvas, executeExistingTool: appContext,
      listWorkflowDescriptors: () => catalog, saveDerivedWorkflow: save,
    }),
  });
  const hostRef = { current: render([source]) };
  const deps = nativeChatRuntimeVerification({ conversationId: 'c', runId: 'm', canvasId, hostRef, recentMessages: () => [] });
  deps.scope = async () => ({ conversationId: 'c', accountId: 'account' });
  const verifier = await ChatRuntimeHostVerification.create('c', 'm', deps);
  const args = { sourceId: source.id, label: '另存版本', changes: [{ id: 'view-1', inputs: ['view-0'] }] };
  const turn = { ...context, canvasId };
  const saved = await hostRef.current.executeTool('derive_workflow', args, turn);
  const variant = save.mock.calls[0][0];
  const call: ChatToolCall = { id: 'save', messageId: 'm', toolName: 'derive_workflow', argumentsJson: JSON.stringify(args),
    resultJson: JSON.stringify(saved), status: 'completed', createdAt: 1 };
  const signal = new AbortController().signal;
  // A save can finish before React has committed the new workflow catalog.
  await verifier.record([call], canvasId, signal);
  hostRef.current = render([source, variant]);
  const read = await hostRef.current.executeTool('list_workflows', { workflowId: variant.id }, turn);
  expect(read).toMatchObject({ workflowId: variant.id, totalNodes: variant.nodes.length });
  const history = [call, { ...call, id: 'read', toolName: 'list_workflows', resultJson: JSON.stringify(read) }];
  const verify = () => verifier.verifyForFinish(history, canvasId, signal);
  const gate = await verify();
  expect(gate.canClaimCompleted).toBe(true);
  expect(gate.reports.map(report => report.kind)).toEqual(['canvas', 'workflow']);
  expect(appContext).not.toHaveBeenCalled();
  // A tool argument cannot request the privileged host projection.
  await hostRef.current.executeTool('app_get_context', { hostReadback: { nodeIds: ['module'] } }, turn);
  expect(appContext).toHaveBeenCalledOnce();

  const changed = structuredClone(variant);
  changed.nodes[0].ai!.prompt = '另一次编辑';
  hostRef.current = render([source, changed]);
  expect((await verify()).blockers).toMatchObject([{ targetId: 'save:workflow', status: 'failed' }]);
  // Neither the successful model read nor the unchanged instance proves the
  // template still exists. A switched canvas cannot satisfy this receipt either.
  hostRef.current = render([source]);
  expect((await verify()).blockers).toMatchObject([{ targetId: 'save:workflow', status: 'unverified' }]);
  hostRef.current = render([source, variant], 'other');
  expect((await verify()).blockers).toMatchObject([
    { targetId: 'save:canvas', status: 'unverified' }, { targetId: 'save:workflow', status: 'unverified' },
  ]);
  expect(save).toHaveBeenCalledOnce();
  expect(input.generateMedia).not.toHaveBeenCalled();
});

it('reads a portable instance and saves a three-output copy without running generation', async () => {
  const save = vi.fn(() => 'new-node');
  const exec = createInspirationChatToolExecutor({ ...input, saveDerivedWorkflow: save });
  const file = { id:'f', messageId:'m', createdAt:0, path:'workflow://f', type:'workflow' as const, metadataJson: JSON.stringify({
    raw: { type:'inspiration-drawer-workflow-instance', version:1, workflow:source }
  }) };
  const turn = { ...context, currentUserAttachments: [file] };
  expect(await exec('list_workflows', { workflowId:'f', offset: 2, limit: 1 }, turn)).toMatchObject({totalNodes:6,nodes:[{id:'view-2', count:1}]});
  expect(await exec('derive_workflow', { sourceId:'f', label:'三张图', removeNodeIds:['view-3','view-4','view-5'] }, turn))
    .toMatchObject({nodeId:'new-node',steps:3,executed:false});
  expect(save.mock.calls).toHaveLength(1);
  expect(source.nodes).toHaveLength(6);
  expect(input.generateMedia).not.toHaveBeenCalled();
});

it('uses the inner template for an existing chat attachment that only recorded the selected module', async () => {
  const save = vi.fn(() => 'new-module');
  let canvas = 'canvas-a';
  const module = {
    id: 'old-module', item: { type: 'text', name: source.label }, ai: { type: 'workflow', workflow: source },
  } as CanvasImageItem;
  const execute = createInspirationChatToolExecutor({
    ...input, getActiveCanvasId: () => canvas, getCanvasItems: () => [module], saveDerivedWorkflow: save,
  });
  const snapshot = createCanvasWorkflowSnapshot([{ id: module.id, type: 'workflow', name: source.label }], source.label);
  const file = { ...createWorkflowAttachment(snapshot), messageId: 'prior', createdAt: 0 };
  const turn = { ...context, canvasId: canvas, recentMessages: [{
    id: 'prior', conversationId: context.conversationId, role: 'user' as const, content: '', status: 'completed' as const,
    createdAt: 0, attachments: [file], toolCalls: [],
  }] };
  const request = { workflowId: file.id };
  expect(await execute('list_workflows', request, turn)).toMatchObject({
    workflowId: file.id, totalNodes: 6, nodes: expect.arrayContaining([expect.objectContaining({ id: 'view-3', type: 'image-generator',
      inputs: [], count: 1, presetPrompt: '产品主视图', aspectRatio: '16:9' })]),
  });
  expect(await execute('derive_workflow', { sourceId: file.id, label: '两个角度', removeNodeIds: ['view-1', 'view-2', 'view-4', 'view-5'] }, turn))
    .toMatchObject({ steps: 2, executed: false });
  expect(save.mock.calls).toHaveLength(1);
  canvas = 'canvas-b';
  await expect(execute('list_workflows', request, turn)).rejects.toThrow('未找到完整工作流');
});

it('keeps explicit attachment, module and catalog identities after selection changes and saves the module in final mode', async () => {
  const module = { id: 'module', item: { type: 'text', name: editable.label },
    ai: { type: 'workflow', workflow: editable, workflowOutputMode: 'final' } } as CanvasImageItem;
  const other = { id: 'other', item: { type: 'text', name: source.label },
    ai: { type: 'workflow', workflow: source, workflowOutputMode: 'all' } } as CanvasImageItem;
  const attachment = { ...createWorkflowAttachment(createWorkflowTemplateSnapshot(source, 'canvas')), messageId: 'm', createdAt: 0 };
  const turn = { ...context, canvasId: 'canvas', currentUserAttachments: [attachment] };
  let selected = module.id;
  const save = vi.fn((_variant: CanvasWorkflowTemplate, _mode: 'all' | 'final') => 'copy');
  const execute = createInspirationChatToolExecutor({ ...input, getActiveCanvasId: () => turn.canvasId,
    getCanvasItems: () => [module, other], getSelectedCanvasIds: () => [selected],
    listWorkflowDescriptors: () => [source], saveDerivedWorkflow: save });
  expect(await execute('list_workflows', {}, turn)).toMatchObject({ workflows: expect.arrayContaining([
    expect.objectContaining({ id: attachment.id, sourceKind: 'attachment' }),
    expect.objectContaining({ id: module.id, sourceKind: 'canvas', templateId: editable.id }),
    expect.objectContaining({ id: source.id, sourceKind: 'catalog' }),
  ]) });
  selected = other.id;
  for (const [workflowId, sourceKind] of [[attachment.id, 'attachment'], [source.id, 'catalog'], [other.id, 'canvas']]) {
    expect(await execute('list_workflows', { workflowId }, turn)).toMatchObject({ sourceKind, totalNodes: 6, outputMode: 'all' });
  }
  expect(await execute('list_workflows', { workflowId: module.id }, turn)).toMatchObject({
    sourceKind: 'canvas', nodeId: module.id, totalNodes: 3, outputMode: 'final', imageOutputs: [{ ordinal: '01', nodeId: 'view-1' }],
  });
  expect(await execute('derive_workflow', { sourceId: module.id, label: '终图版', keepImageOutputs: ['01'],
    changes: [{ id: 'brief', label: '需求分析' }] }, turn)).toMatchObject({
    sourceId: module.id, sourceKind: 'canvas', selectedOutputNodeIds: ['view-1'], nodeId: 'copy', executed: false,
  });
  expect(save).toHaveBeenCalledOnce();
  const [copy, mode] = save.mock.calls[0];
  expect(mode).toBe('final');
  expect(copy.nodes.map(node => node.id)).toEqual(['brief', 'view-0', 'view-1']);
  expect(copy.nodes[0].item.name).toBe('需求分析');
  expect(editable.nodes[0].item.name).toBe('分析');
});

it('rejects ambiguous, conflicting and removed source IDs instead of editing the selected module', async () => {
  const module = { id: source.id, item: { type: 'text', name: editable.label },
    ai: { type: 'workflow', workflow: editable } } as CanvasImageItem;
  const save = vi.fn(() => 'unexpected');
  const turn = { ...context, canvasId: 'canvas' };
  const execute = createInspirationChatToolExecutor({ ...input, getActiveCanvasId: () => turn.canvasId,
    getCanvasItems: () => [module], getSelectedCanvasIds: () => [module.id],
    listWorkflowDescriptors: () => [source], saveDerivedWorkflow: save });
  await expect(execute('list_workflows', { workflowId: module.id }, turn)).rejects.toThrow('多个工作流来源');
  await expect(execute('derive_workflow', { sourceId: module.id, label: '冲突' }, turn)).rejects.toThrow('多个工作流来源');
  await expect(execute('derive_workflow', { sourceId: module.id, workflowId: 'other', label: '冲突' }, turn)).rejects.toThrow('ID 冲突');
  await expect(execute('derive_workflow', { sourceId: 'removed', label: '副本' }, turn)).rejects.toThrow('未找到完整工作流');
  expect(save).not.toHaveBeenCalled();
});

it('reads a complete saved selection even after the original canvas node is gone', async () => {
  const save = vi.fn(() => 'new-module');
  const execute = createInspirationChatToolExecutor({ ...input, saveDerivedWorkflow: save });
  const file = { ...createWorkflowAttachment(createWorkflowTemplateSnapshot(source, 'canvas')), messageId: 'm', createdAt: 0 };
  const turn = { ...context, currentUserAttachments: [file] };
  expect(await execute('list_workflows', { workflowId: file.id }, turn)).toMatchObject({
    workflowId: file.id, description: source.hint, userInput: expect.objectContaining({ required: true }), totalNodes: 6,
  });
  expect(await execute('derive_workflow', { sourceId: file.id, label: '继续修改' }, turn)).toMatchObject({ executed: false });
  expect(save).toHaveBeenCalledOnce();
});

it('derives 01 and 04 from an imported workflow, carrying dependencies and the exact model without executing', async () => {
  const images = source.nodes.map((node, index) => ({
    ...node, item: { ...node.item, name: `0${index + 1} 角度` }, inputs: ['analysis'],
    ai: { ...node.ai, model: 'previous-model', providerChannelId: 'previous-route' },
  }));
  const original: CanvasWorkflowTemplate = {
    ...source, nodes: [{ id: 'analysis', x: 0, y: 0, width: 200, height: 200,
      textMode: 'agent', item: { type: 'text', content: '分析产品定位' } }, ...images],
  };
  const file = { id: 'json-import', type: 'workflow' as const, path: 'workflow://json-import', messageId: 'm', createdAt: 0,
    metadataJson: JSON.stringify({ raw: { type: 'inspiration-drawer-canvas-templates', version: 1, workflows: [original] } }) };
  const turn = { ...context, currentUserAttachments: [file] };
  const save = vi.fn((_workflow: CanvasWorkflowTemplate) => 'derived');
  const execute = createInspirationChatToolExecutor({
    ...input, saveDerivedWorkflow: save, listWorkflowImageModels: () => ['Nano Banana 2.1'],
    resolveWorkflowImageModel: model => model === 'banana2.1' ? { ok: true, label: 'Nano Banana 2.1', patch: {
      model: 'gemini-nano-banana-2-1', provider: 'new-api', credentialSource: 'wallet', providerChannelId: 'new-route',
    } } : { ok: false, availableModels: ['Nano Banana 2.1'] },
  });
  expect(await execute('list_workflows', { workflowId: file.id }, turn)).toMatchObject({
    availableImageModels: ['Nano Banana 2.1'],
    imageOutputs: expect.arrayContaining([
      expect.objectContaining({ ordinal: '01', nodeId: 'view-0' }),
      expect.objectContaining({ ordinal: '04', nodeId: 'view-3' }),
    ]),
  });
  const request = { sourceId: file.id, label: '01 和 04', keepImageOutputs: ['01', '04'] };
  await expect(execute('derive_workflow', { ...request, imageModel: 'unavailable' }, turn)).rejects.toThrow('无法唯一匹配');
  expect(save).not.toHaveBeenCalled();
  expect(await execute('derive_workflow', { ...request, imageModel: 'banana2.1' }, turn)).toMatchObject({
    selectedOutputNodeIds: ['view-0', 'view-3'], imageModel: 'Nano Banana 2.1', nodeId: 'derived', steps: 3, executed: false,
  });
  expect(save.mock.calls[0][0].nodes.map(node => node.id)).toEqual(['analysis', 'view-0', 'view-3']);
  expect(save.mock.calls[0][0].nodes.slice(1)).toMatchObject(Array.from({ length: 2 }, () => ({
    ai: { model: 'gemini-nano-banana-2-1', credentialSource: 'wallet', providerChannelId: 'new-route' }, inputs: ['analysis'],
  })));
  expect(original.nodes).toHaveLength(7);
  expect(original.nodes[1].ai?.model).toBe('previous-model');
  expect(input.generateMedia).not.toHaveBeenCalled();
});

it('sums exact settled amounts by request, including repeats and zero-credit membership rounds', () => {
  const charge = (id:string, credits:string) => walletChargeUsage({requestId:id, credits});
  const first = mergeChatUsage(charge('a','0.100001'), charge('b','0.200002'));
  expect(mergeChatUsage(first,charge('a','0.100001'))?.settledCredits).toBe('0.300003');
  expect(charge('free','0.000000')?.settledCredits).toBe('0');
  expect(mergeChatUsage(first,{ inputTokens:43 })?.settledCredits).toBe('0.300003');
});

it('reports partial collection exactly as acknowledged by the drawer', async () => {
  const saved = { requested:3, saved:1, images:[{id:'actual',path:'C:/fixture/lamp.jpg'}] };
  const collectWebImages = vi.fn().mockResolvedValue(saved);
  const execute = createInspirationChatToolExecutor({ ...input, collectWebImages });
  expect(await execute('collect_web_images', {query:'台灯',count:3},context)).toEqual(saved);
  expect(collectWebImages).toHaveBeenCalledWith('台灯',3,undefined);
  await expect(execute('collect_web_images', {query:'台灯',count:31},context)).rejects.toThrow();
});
