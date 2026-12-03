import { it, expect, vi } from 'vitest';
import { createInspirationChatToolExecutor } from './inspirationChatToolExecutor';
import type { ChatToolExecutionContext } from '../model/chatTypes';
import type { CanvasWorkflowTemplate } from '../../canvasTemplates';
import type { CanvasImageItem } from '../../canvasModel';
import { mergeChatUsage, walletChargeUsage } from '../runtime/walletChargeUsage';
import { createCanvasWorkflowSnapshot, createWorkflowAttachment, createWorkflowTemplateSnapshot } from '../attachments/chatWorkflowAttachments';

const source: CanvasWorkflowTemplate = { id: 'industrial', label: '工业设计效果图', hint: '参考', userInput: { enabled: true, required: true },
  nodes: Array.from({ length: 6 }, (_, i) => ({ id: 'view-' + i, x: i * 300, y: 0, width: 200, height: 200,
    item: { type: 'image', content: '展示产品' }, ai: { type: 'image-generator', prompt: '产品主视图', count: 1, aspectRatio: '16:9', outputFormat: 'jpg' } })) };
const context: ChatToolExecutionContext = { userText: '另存三张图版本', conversationId: 'c', messageId:'m', recentMessages: [], executionSource: 'desktop' };
const input = { listWorkflowDescriptors: () => [], executeExistingTool: vi.fn(), generateMedia: vi.fn(), createFile: vi.fn(), searchWeb: vi.fn() };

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
