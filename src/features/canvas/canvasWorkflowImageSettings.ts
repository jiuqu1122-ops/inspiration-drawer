import type { RoundedSelectOption } from '../../components/RoundedSelect';
import {
  CANVAS_AI_DEFAULT_ASPECT_RATIO, getCanvasAiAspectRatioOptionsForModel, getCanvasAspectRatioLabel,
} from '../../utils/canvasAiAspectRatio';
import { getCanvasAiDefaultModel, normalizeCanvasAiProvider, parseCanvasAiModelChoiceValue } from '../../utils/canvasAiConfig';
import { getCanvasWorkflowGeneratorNodes, getCanvasWorkflowTerminalNodeTemplates } from '../../utils/canvasWorkflowRuntime';
import { getImageAspectRatioOptionsForResolution, resolveImageModelCapabilities } from '../aiModelCapabilities';
import {
  getCanvasAiImageResolutionValues, getCanvasAiImageResolutionValuesForCandidates, getCanvasAiPublicImageModelName,
} from '../canvasAiImage';
import { hasHistoricalLocalMediaRoute, type CanvasAiItemData } from '../canvasModel';
import type { CanvasWorkflowNodeTemplate, CanvasWorkflowTemplate } from '../canvasTemplates';
import { findCanvasImageModelChoice, resolveCanvasImageRequestSettings } from './canvasImageRequestSettings';

export type WorkflowImageField = 'model' | 'aspectRatio' | 'resolution';
type ImageNode = CanvasWorkflowNodeTemplate & { ai: Partial<CanvasAiItemData> };
export const workflowImageNodes = (workflow: CanvasWorkflowTemplate) =>
  workflow.nodes.filter((node): node is ImageNode => node.ai?.type === 'image-generator');

const ratioKey = (value: string) => /^\d+\s*[x×]\s*\d+$/i.test(value) ? getCanvasAspectRatioLabel(value) : value;
const commonValues = (lists: string[][]) => [...new Set(lists[0])].filter(v => lists.every(list => list.includes(v)));
const sharedValue = (values: string[]) => values.every(v => v === values[0]) ? values[0] : '';

export function workflowOutputRatioLabel(workflow: CanvasWorkflowTemplate, finalOnly: boolean) {
  const outputs = finalOnly ? getCanvasWorkflowTerminalNodeTemplates(workflow) : getCanvasWorkflowGeneratorNodes(workflow);
  if (!outputs.length) return '';
  const ratio = sharedValue(outputs.map(node => ratioKey(node.ai?.aspectRatio || CANVAS_AI_DEFAULT_ASPECT_RATIO)));
  return ratio === 'auto' ? '自动' : ratio || '多种比例';
}

function imageCapabilities(ai: ImageNode['ai']) {
  const provider = normalizeCanvasAiProvider(ai.provider);
  const model = ai.model || getCanvasAiDefaultModel(provider);
  const candidates = ai.providerCandidates;
  const route = candidates?.find(entry => entry.provider === provider && entry.providerChannelId === ai.providerChannelId)
    ?? candidates?.[0];
  const resolutions = getCanvasAiImageResolutionValuesForCandidates(candidates);
  const capabilities = resolveImageModelCapabilities({
    canonical: route?.modelCapabilities,
    legacy: { resolutions: resolutions.length ? resolutions : getCanvasAiImageResolutionValues(provider, model, route?.capabilities) },
  });
  return { provider, model, capabilities, providerCandidates: candidates, legacyModelCapabilities: route?.capabilities };
}

// Match each node against the same wallet choices used by generation. Do not
// migrate old local routes until the user actually selects a replacement.
function describeImage(node: ImageNode, choices: ReturnType<typeof readChoices>) {
  const { ai } = node;
  const provider = normalizeCanvasAiProvider(ai.provider);
  const model = ai.model || getCanvasAiDefaultModel(provider);
  const match = hasHistoricalLocalMediaRoute(ai) ? undefined : findCanvasImageModelChoice(choices, {
    provider, model, providerChannelId: ai.providerChannelId,
    canonicalModelId: ai.providerCandidates?.find(candidate => candidate.canonicalModelId)?.canonicalModelId,
    publicModel: getCanvasAiPublicImageModelName(provider, model),
  });
  const selected = choices.find(option => option === match);
  const settings = imageCapabilities(selected || ai);
  const { capabilities } = settings;
  const requested = ai.resolution || capabilities.defaultResolution;
  const resolutions = capabilities.resolutions.map(value => value.toUpperCase());
  const resolution = resolutions.find(v => v === requested?.toUpperCase())
    ?? capabilities.defaultResolution?.toUpperCase() ?? (resolutions.includes('2K') ? '2K' : resolutions[0]);
  const allowed = getImageAspectRatioOptionsForResolution(capabilities, resolution);
  const ratios = allowed.length ? allowed : getCanvasAiAspectRatioOptionsForModel(settings.model, resolution).map(o => o.value);
  const aspectRatio = ratioKey(ai.aspectRatio || CANVAS_AI_DEFAULT_ASPECT_RATIO);
  return { node, settings, resolutions, resolution, ratios: ratios.map(ratioKey), aspectRatio,
    model: selected?.value ?? model, label: selected?.label || getCanvasAiPublicImageModelName(provider, model) || model };
}

function readChoices(options: RoundedSelectOption[]) {
  return options.flatMap(option => {
    const choice = parseCanvasAiModelChoiceValue(option.value);
    return choice && !option.disabled && !option.hiddenInMenu ? [{ ...choice, value: option.value, label: option.label }] : [];
  });
}

export function getWorkflowImageSettings(workflow: CanvasWorkflowTemplate, options: RoundedSelectOption[], nodeId = '') {
  const choices = readChoices(options);
  const images = workflowImageNodes(workflow)
    .filter(node => !nodeId || node.id === nodeId)
    .map(node => describeImage(node, choices));
  if (!images.length) return null;
  const common = (field: WorkflowImageField) => sharedValue(images.map(image => image[field] || ''));
  const ratioOptions = commonValues(images.map(image => image.ratios));
  const resolutionOptions = commonValues(images.map(image => image.resolutions));
  const modelOptions = choices.map(({ value, label }) => ({ value, label }));
  const models = common('model');
  return {
    model: { value: models, options: modelOptions, fallback: models ? images[0].label : '多种模型' },
    aspectRatio: { value: common('aspectRatio'), options: ratioOptions.map(value => ({ value, label: value === 'auto' ? '自动' : value })),
      fallback: common('aspectRatio') || (ratioOptions.length ? '多种比例' : '无共同选项') },
    resolution: { value: common('resolution'), options: resolutionOptions.map(value => ({ value, label: value })),
      fallback: resolutionOptions.length ? '多种清晰度' : images.length === 1 ? '模型默认' : '无共同选项' },
    change(field: WorkflowImageField, value: string) {
      const choice = choices.find(entry => entry.value === value);
      if (field === 'model' ? !choice : !(field === 'aspectRatio' ? ratioOptions : resolutionOptions).includes(value)) return workflow;
      const changes = new Map<CanvasWorkflowNodeTemplate, ImageNode['ai']>();
      for (const image of images) {
        if (image[field] === value) continue;
        const { node } = image;
        const nextModel = field === 'model' ? choice : undefined;
        const settings = nextModel ? imageCapabilities(nextModel) : image.settings;
        const sizes = settings.capabilities.resolutions;
        const requested = field === 'resolution' ? value : image.resolution;
        const resolution = sizes.find(v => v.toUpperCase() === requested) || settings.capabilities.defaultResolution;
        const resolved = resolveCanvasImageRequestSettings({
          ...settings, resolution, aspectRatio: field === 'aspectRatio' ? value : image.aspectRatio,
        });
        changes.set(node, {
          ...node.ai,
          ...(nextModel && {
            provider: nextModel.provider, credentialSource: nextModel.source, model: nextModel.model,
            providerChannelId: nextModel.providerChannelId, providerCandidates: nextModel.providerCandidates,
            imageProtocol: undefined,
          }),
          ...(field !== 'aspectRatio' && { resolution: resolved.resolution }),
          aspectRatio: resolved.aspectRatio,
        });
      }
      // Built-ins otherwise resolve back to the shared original on the next read.
      return changes.size ? { ...workflow, builtin: false,
        nodes: workflow.nodes.map(node => changes.has(node) ? { ...node, ai: changes.get(node) } : node) } : workflow;
    },
  };
}
