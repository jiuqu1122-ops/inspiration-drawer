import { it, expect, vi } from 'vitest';
import { createInspirationChatToolExecutor } from './inspirationChatToolExecutor';
import type { ChatToolExecutionContext } from '../model/chatTypes';
import type { CanvasWorkflowTemplate } from '../../canvasTemplates';
import { mergeChatUsage, walletChargeUsage } from '../runtime/walletChargeUsage';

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
