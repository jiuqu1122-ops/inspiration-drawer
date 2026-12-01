import type { CanvasWorkflowTemplate } from '../../canvasTemplates';
import { normalizeCanvasWorkflowTemplate } from '../../../services/canvasTemplateStorage';
import { validateCanvasWorkflowTemplate } from '../../../utils/canvasWorkflowDefinitions';
import type { ChatToolExecutionContext } from '../model/chatTypes';

export function readAttachedWorkflows(context: ChatToolExecutionContext) {
  const attachments = [...(context.currentUserAttachments ?? []), ...context.recentMessages
    .filter(m => m.role === 'user' && m.conversationId === context.conversationId).reverse().flatMap(m => m.attachments)];
  const seen = new Set<string>();
  const files: { id: string; template: CanvasWorkflowTemplate }[] = [];
  for (const file of attachments) {
    if (file?.type !== 'workflow' || !file.metadataJson || seen.has(file.id)) continue;
    seen.add(file.id);
    try {
      const { raw, snapshot } = JSON.parse(file.metadataJson);
      const entries = raw?.workflows ?? [raw?.workflow ?? raw ?? snapshot];
      if (!Array.isArray(entries)) continue;
      entries.forEach((entry, index) => {
        if (!Array.isArray(entry?.nodes) || !entry.nodes.every((node: {item?: {type?: string}}) => node?.item?.type)) return;
        const template = normalizeCanvasWorkflowTemplate({ ...(entry === snapshot ? snapshot.metadata : {}), ...entry, label: entry.label || snapshot?.label });
        if (template) files.push({ id: entries.length === 1 ? file.id : file.id + ':' + index, template });
      });
    } catch { continue; }
  }
  return files;
}

export function workflowDetails(source: CanvasWorkflowTemplate, args: Record<string, unknown>) {
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const limit = Math.max(1, Math.min(20, Math.floor(Number(args.limit) || 8)));
  return { name: source.label, description: source.hint, userInput: source.userInput, totalNodes: source.nodes.length,
    offset, nodes: source.nodes.slice(offset, offset + limit).map(node => ({
      id: node.id, label: node.item.name, type: node.ai?.type || node.item.type, inputs: node.inputs || [],
      textMode: node.textMode, text: node.item.type === 'text' ? node.item.content : undefined,
      prompt: node.ai?.prompt, presetPrompt: node.ai?.presetPrompt, count: node.ai?.count, model: node.ai?.model,
      aspectRatio: node.ai?.aspectRatio, externalInputTypes: node.externalInputTypes, slot: node.internalSlot?.label,
    })) };
}

export function deriveWorkflow(source: CanvasWorkflowTemplate, args: Record<string, unknown>): CanvasWorkflowTemplate {
  if (typeof args.label !== 'string' || !args.label.trim()) throw new Error('请填写新工作流名称。');
  const workflow = structuredClone(source);
  const remove = args.removeNodeIds ?? [];
  const changes = args.changes ?? [];
  if (!Array.isArray(remove) || !Array.isArray(changes)) throw new Error('步骤修改参数必须是数组。');
  const ids = new Set(workflow.nodes.map(node => node.id));
  if (remove.some(id => !ids.has(id))) throw new Error('要移除的步骤不存在。');
  workflow.nodes = workflow.nodes.filter(node => !remove.includes(node.id));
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
  const { errors } = validateCanvasWorkflowTemplate(workflow);
  if (errors.length) throw new Error(errors.join('\n'));
  return { ...workflow, id: crypto.randomUUID(), label: args.label.trim().slice(0, 32), builtin: false, createdAt: Date.now() };
}
