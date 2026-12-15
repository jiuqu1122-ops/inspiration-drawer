import { detectUserLanguagePolicy } from './recipes/industrialDesignReviewRecipe';
import { normalizeLanguagePolicy } from './workflowPlanning';
import type { WorkflowOutputSpec, WorkflowRecipeDraft } from './workflowRecipeTypes';

/** Keep unfinished drafts separate across conversations and canvases in the same window. */
export function scopedWorkflowDraft(drafts: Map<string, WorkflowRecipeDraft>, scope: string) {
  return {
    get current() { return drafts.get(scope) ?? null; },
    set current(draft: WorkflowRecipeDraft | null) {
      if (draft) drafts.set(scope, draft);
      else drafts.delete(scope);
    },
  };
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function stringField(value: unknown, key: string, fallback = '') {
  if (value == null) return fallback;
  if (typeof value !== 'string') throw new Error(`工作流草稿 ${key} 必须是文字`);
  return value;
}

// Tool proposals can omit optional values. Unlike the planning pass, never rewrite
// existing IDs, trim prompts, change the graph, or cap the number of outputs.
export function normalizeToolWorkflowDraft(
  input: unknown, id: string, request: string, languageOverride?: unknown,
): WorkflowRecipeDraft {
  if (!record(input) || !Array.isArray(input.outputs)) throw new Error('工作流草稿需要 outputs 数组');
  const metadata = record(input.metadata) ? input.metadata : {};
  const originalRequest = stringField(metadata.originalRequest, 'metadata.originalRequest', request);
  const languagePolicy = normalizeLanguagePolicy(languageOverride,
    normalizeLanguagePolicy(input.languagePolicy, detectUserLanguagePolicy(originalRequest)));
  const ids = new Set<string>();
  const outputs = input.outputs.map((row, index): WorkflowOutputSpec => {
    const key = `outputs[${index}]`;
    if (!record(row)) throw new Error(`工作流草稿 ${key} 必须是节点对象`);
    const outputId = stringField(row.id, key + '.id') || 'output_' + (index + 1);
    if (!outputId.trim() || ids.has(outputId)) throw new Error(`工作流草稿 ${key}.id 为空或重复`);
    ids.add(outputId);
    const type = row.type ?? 'image_generator';
    if (type !== 'image_generator' && type !== 'text_agent' && type !== 'video_generator') {
      throw new Error(`工作流草稿 ${key}.type 不支持`);
    }
    const roles = row.inputRoles ?? [];
    if (!Array.isArray(roles) || !roles.every(role => typeof role === 'string')) {
      throw new Error(`工作流草稿 ${key}.inputRoles 必须是字符串数组`);
    }
    for (const field of ['aspectRatio', 'resolution', 'targetSize', 'provider', 'model']) {
      stringField(row[field], key + '.' + field);
    }
    return {
      ...row, id: outputId, type, inputRoles: roles,
      title: stringField(row.title, key + '.title', outputId),
      prompt: stringField(row.prompt, key + '.prompt'),
      enabled: row.enabled !== false, editable: row.editable !== false,
      order: typeof row.order === 'number' && Number.isFinite(row.order) ? row.order : index + 1,
    };
  });
  const inputs = input.inputs ?? [];
  if (!Array.isArray(inputs)) throw new Error('工作流草稿 inputs 必须是数组');
  const strategy = record(input.strategy) ? input.strategy : undefined;
  const enabled = strategy?.enabled === true;
  return {
    ...input, id, outputs, languagePolicy,
    name: stringField(input.name, 'name', '工作流草稿'),
    description: stringField(input.description, 'description'),
    inputs: inputs.map((item, index) => {
      if (!record(item)) throw new Error(`工作流草稿 inputs[${index}] 必须是对象`);
      const inputId = stringField(item.id, 'inputs.id', 'input_' + (index + 1));
      return {
        ...item, id: inputId, label: stringField(item.label, 'inputs.label', inputId),
        required: item.required !== false,
        type: item.type === 'file' || item.type === 'text' ? item.type : 'image',
      };
    }),
    strategy: strategy ? {
      ...strategy, enabled, mode: enabled ? 'enabled' : 'disabled',
      title: stringField(strategy.title, 'strategy.title'),
      prompt: stringField(strategy.prompt, 'strategy.prompt'),
    } : undefined,
    metadata: { ...metadata, originalRequest, createdBy: 'app-agent', editable: true },
  };
}
