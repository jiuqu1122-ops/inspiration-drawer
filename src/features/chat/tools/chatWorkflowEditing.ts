import type { CanvasWorkflowNodeTemplate, CanvasWorkflowTemplate } from '../../canvasTemplates';
import type { CanvasAiItemData } from '../../canvasModel';
import { DEFAULT_CANVAS_WORKFLOW_USER_INPUT } from '../../canvasWorkflowUserInput';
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

const nodeLabel = (node: CanvasWorkflowNodeTemplate) => node.item.name || node.ai?.presetLabel;

export function workflowDetails(source: CanvasWorkflowTemplate, args: Record<string, unknown>, outputMode: ChatWorkflowOutputMode) {
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const limit = Math.max(1, Math.min(20, Math.floor(Number(args.limit) || 8)));
  return { name: source.label, description: source.hint, userInput: source.userInput, totalNodes: source.nodes.length,
    imageOutputs: listChatWorkflowOutputSelectors(source, outputMode), outputMode,
    offset, nodes: source.nodes.slice(offset, offset + limit).map(node => ({
      id: node.id, label: nodeLabel(node), type: node.ai?.type || node.item.type, inputs: node.inputs || [],
      textMode: node.textMode, text: node.item.type === 'text' ? node.item.content : undefined,
      prompt: node.ai?.prompt, presetPrompt: node.ai?.presetPrompt, count: node.ai?.count, model: node.ai?.model,
      aspectRatio: node.ai?.aspectRatio, externalInputTypes: node.externalInputTypes, slot: node.internalSlot?.label,
    })) };
}

type WorkflowModelPatch = Pick<CanvasAiItemData, 'model' | 'provider' | 'providerChannelId' | 'credentialSource' | 'providerCandidates' | 'imageProtocol'>;

function patchUserInput(current: CanvasWorkflowTemplate['userInput'], patch: unknown) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) {
    throw new Error('userInput 必须是包含修改项的对象。');
  }
  const next = { ...(current ?? DEFAULT_CANVAS_WORKFLOW_USER_INPUT) };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'enabled' || key === 'required' || key === 'acceptImages' || key === 'acceptFiles') {
      if (typeof value !== 'boolean') throw new Error(`userInput.${key} 必须是布尔值。`);
      next[key] = value;
    } else if (key === 'label' || key === 'placeholder') {
      const limit = key === 'label' ? 80 : 240;
      if (typeof value !== 'string' || !value.trim() || value.trim().length > limit) {
        throw new Error(`userInput.${key} 必须是 1–${limit} 个字符的文字。`);
      }
      next[key] = value.trim();
    } else if (key === 'type' && value === 'text') {
      next.type = value;
    } else {
      throw new Error(`不支持此用户输入配置：userInput.${key}。`);
    }
  }
  return next;
}

const editableFields = ['label', 'name', 'prompt', 'count', 'inputs'];
function changeTargetId(source: CanvasWorkflowTemplate, change: Record<string, unknown>) {
  if (!change || typeof change !== 'object' || Array.isArray(change)
    || Object.keys(change).some(key => key !== 'id' && key !== 'targetLabel' && !editableFields.includes(key))
    || !editableFields.some(key => change[key] !== undefined)) {
    throw new Error('请提供有效的节点修改项。');
  }
  const { id, targetLabel } = change;
  if (id !== undefined) {
    if (typeof id !== 'string' || !id.trim() || targetLabel !== undefined) {
      throw new Error('请用原节点 id 或唯一的 targetLabel 定位，二选一。');
    }
    return id;
  }
  if (typeof targetLabel !== 'string' || !targetLabel.trim()) throw new Error('请指定原节点 id 或唯一的 targetLabel。');
  // Resolve against the entire original graph, even after filtering outputs or renaming earlier steps.
  const matches = source.nodes.filter(node => nodeLabel(node) === targetLabel);
  if (!matches.length) throw new Error(`没有名为「${targetLabel}」的步骤。`);
  if (matches.length > 1) throw new Error(`步骤名称「${targetLabel}」不唯一，请使用节点 id。`);
  return matches[0].id;
}

export function deriveWorkflow(source: CanvasWorkflowTemplate, args: Record<string, unknown>,
  { outputMode, imageModel }: { outputMode: ChatWorkflowOutputMode; imageModel?: WorkflowModelPatch },
) {
  if (typeof args.label !== 'string' || !args.label.trim()) throw new Error('请填写新工作流名称。');
  const workflow = structuredClone(source);
  if (args.userInput !== undefined) workflow.userInput = patchUserInput(workflow.userInput, args.userInput);
  const { removeNodeIds: remove = [], changes = [] } = args;
  if (!Array.isArray(remove) || !Array.isArray(changes)) throw new Error('步骤修改参数必须是数组。');
  const ids = new Set(workflow.nodes.map(node => node.id));
  if (ids.size !== workflow.nodes.length) throw new Error('工作流存在重复的步骤 ID。');
  if (remove.some(id => !ids.has(id))) throw new Error('要移除的步骤不存在。');
  if (args.keepImageOutputs !== undefined && remove.length) throw new Error('请只传保留的生图输出，或只传要移除的步骤 ID。');
  const selected = args.keepImageOutputs === undefined ? undefined : selectChatWorkflowOutputs(workflow, args.keepImageOutputs, outputMode);
  workflow.nodes = selected?.nodes ?? workflow.nodes.filter(node => !remove.includes(node.id));
  if (!workflow.nodes.length) throw new Error('至少保留一个步骤。');
  const edited = new Set<string>();
  for (const change of changes) {
    const id = changeTargetId(source, change);
    const node = workflow.nodes.find(n => n.id === id);
    if (!node) throw new Error(`步骤「${id}」不存在或未保留。`);
    if (edited.has(id)) throw new Error(`步骤「${id}」重复修改，请合并为一项。`);
    edited.add(node.id);
    if (change.label !== undefined || change.name !== undefined) {
      if (change.label !== undefined && change.name !== undefined) throw new Error('节点新名称只需指定 label 或 name。');
      const label = change.label ?? change.name;
      if (typeof label !== 'string' || !label.trim() || label.trim().length > 80) throw new Error('节点名称必须是 1–80 个字符的文字。');
      node.item.name = label.trim();
      if (node.ai) node.ai.presetLabel = node.item.name;
    }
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
      if (node.ai) {
        if (node.ai.type === 'image-generator') {
          // Older templates copied short presets into the manual prompt. Generation appends both.
          const manual = node.item.content.trim();
          const previous = node.ai.presetPrompt?.trim() || node.ai.prompt?.trim() || manual;
          if (manual && manual === previous) node.item.content = '';
        }
        node.ai.prompt = change.prompt;
        node.ai.presetPrompt = change.prompt;
      } else if (node.item.type === 'text') node.item.content = change.prompt;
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
