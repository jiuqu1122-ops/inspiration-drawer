import type { CanvasWorkflowTemplate } from '../../canvasTemplates';
import type { CanvasAiItemData } from '../../canvasModel';
import { normalizeCanvasWorkflowTemplate } from '../../../services/canvasTemplateStorage';
import { validateCanvasWorkflowTemplate } from '../../../utils/canvasWorkflowDefinitions';
import type { ChatToolExecutionContext } from '../model/chatTypes';
import { parseWorkflowAttachmentSnapshot } from '../attachments/chatWorkflowAttachments';
import { listChatWorkflowOutputSelectors, selectChatWorkflowOutputs, type ChatWorkflowOutputMode } from './chatWorkflowSelection';

export type ChatWorkflowSource = { template: CanvasWorkflowTemplate; outputMode: ChatWorkflowOutputMode };

export function readAttachedWorkflows(context: ChatToolExecutionContext, resolveCanvasWorkflow?: (id: string) => ChatWorkflowSource | undefined) {
  const attachments = [...(context.currentUserAttachments ?? []), ...context.recentMessages
    .filter(m => m.role === 'user' && m.conversationId === context.conversationId).reverse().flatMap(m => m.attachments)];
  const seen = new Set<string>();
  const files: ({ id: string } & ChatWorkflowSource)[] = [];
  for (const file of attachments) {
    if (file?.type !== 'workflow' || !file.metadataJson || seen.has(file.id)) continue;
    seen.add(file.id);
    try {
      const { raw } = JSON.parse(file.metadataJson);
      const snapshot = parseWorkflowAttachmentSnapshot(file);
      // Older selection attachments stored the module's canvas ID, not its inner steps.
      if (!raw && snapshot?.source === 'selection' && snapshot.nodes.length === 1) {
        const selected = snapshot.nodes[0] as { id?: unknown; type?: unknown } | null;
        if (selected?.type === 'workflow' && typeof selected.id === 'string') {
          const source = resolveCanvasWorkflow?.(selected.id);
          if (source) files.push({ id: file.id, ...source });
          continue;
        }
      }
      const entries = raw?.workflows ?? [raw?.workflow ?? raw ?? snapshot];
      if (!Array.isArray(entries)) continue;
      entries.forEach((entry, index) => {
        if (!Array.isArray(entry?.nodes) || !entry.nodes.every((node: {item?: {type?: string}}) => node?.item?.type)) return;
        const metadata = entry === snapshot ? snapshot?.metadata : undefined;
        const template = normalizeCanvasWorkflowTemplate({
          id: metadata?.templateId, ...metadata, ...entry, label: entry.label || snapshot?.label,
        });
        if (template) files.push({ id: entries.length === 1 ? file.id : file.id + ':' + index, template,
          outputMode: metadata?.outputMode === 'final' ? 'final' : 'all' });
      });
    } catch { continue; }
  }
  return files;
}

export function workflowDetails(source: CanvasWorkflowTemplate, args: Record<string, unknown>, outputMode: ChatWorkflowOutputMode) {
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const limit = Math.max(1, Math.min(20, Math.floor(Number(args.limit) || 8)));
  return { name: source.label, description: source.hint, userInput: source.userInput, totalNodes: source.nodes.length,
    imageOutputs: listChatWorkflowOutputSelectors(source, outputMode), outputMode,
    offset, nodes: source.nodes.slice(offset, offset + limit).map(node => ({
      id: node.id, label: node.item.name || node.ai?.presetLabel, type: node.ai?.type || node.item.type, inputs: node.inputs || [],
      textMode: node.textMode, text: node.item.type === 'text' ? node.item.content : undefined,
      prompt: node.ai?.prompt, presetPrompt: node.ai?.presetPrompt, count: node.ai?.count, model: node.ai?.model,
      aspectRatio: node.ai?.aspectRatio, externalInputTypes: node.externalInputTypes, slot: node.internalSlot?.label,
    })) };
}

type WorkflowModelPatch = Pick<CanvasAiItemData, 'model' | 'provider' | 'providerChannelId' | 'credentialSource' | 'providerCandidates' | 'imageProtocol'>;

export function deriveWorkflow(source: CanvasWorkflowTemplate, args: Record<string, unknown>,
  { outputMode, imageModel }: { outputMode: ChatWorkflowOutputMode; imageModel?: WorkflowModelPatch },
) {
  if (typeof args.label !== 'string' || !args.label.trim()) throw new Error('请填写新工作流名称。');
  const workflow = structuredClone(source);
  const remove = args.removeNodeIds ?? [];
  const changes = args.changes ?? [];
  if (!Array.isArray(remove) || !Array.isArray(changes)) throw new Error('步骤修改参数必须是数组。');
  const ids = new Set(workflow.nodes.map(node => node.id));
  if (remove.some(id => !ids.has(id))) throw new Error('要移除的步骤不存在。');
  if (args.keepImageOutputs !== undefined && remove.length) throw new Error('请只传保留的生图输出，或只传要移除的步骤 ID。');
  const selected = args.keepImageOutputs === undefined ? undefined : selectChatWorkflowOutputs(workflow, args.keepImageOutputs, outputMode);
  workflow.nodes = selected?.nodes ?? workflow.nodes.filter(node => !remove.includes(node.id));
  if (!workflow.nodes.length) throw new Error('至少保留一个步骤。');
  const edited = new Set<string>();
  for (const change of changes) {
    const node = workflow.nodes.find(n => n.id === change?.id);
    if (!node || edited.has(node.id)) throw new Error('修改的步骤重复或不存在。');
    edited.add(node.id);
    if (change.inputs !== undefined) {
      if (!Array.isArray(change.inputs) || change.inputs.some((id: unknown) => typeof id !== 'string')) throw new Error('步骤依赖必须是节点 ID 数组。');
      node.inputs = [...change.inputs];
    }
    if (change.count !== undefined) {
      if (node.ai?.type !== 'image-generator' || !Number.isInteger(change.count) || change.count < 1 || change.count > 4) throw new Error('生图节点每次可生成 1–4 张。');
      node.ai.count = change.count;
    }
    if (change.prompt !== undefined) {
      if (typeof change.prompt !== 'string' || !change.prompt.trim()) throw new Error('步骤提示词不能为空。');
      if (node.ai) { node.ai.prompt = change.prompt; node.ai.presetPrompt = change.prompt; }
      else if (node.item.type === 'text') node.item.content = change.prompt;
      else throw new Error('此节点没有可编辑的提示词。');
    }
  }
  const imageNodes = workflow.nodes.filter(node => node.ai?.type === 'image-generator');
  if (imageModel) {
    if (!imageNodes.length) throw new Error('保留的步骤里没有可替换模型的生图节点。');
    for (const node of imageNodes) node.ai = { ...node.ai, ...imageModel };
  }
  const { errors } = validateCanvasWorkflowTemplate(workflow);
  if (errors.length) throw new Error(errors.join('\n'));
  const variant = { ...workflow, id: crypto.randomUUID(), label: args.label.trim().slice(0, 32), builtin: false, createdAt: Date.now() };
  return { variant, selectedOutputNodeIds: selected?.outputNodeIds, imageNodeIds: imageNodes.map(node => node.id) };
}
