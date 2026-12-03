import type { RoundedSelectOption } from '../../../components/RoundedSelect';
import type { CloudImageModelsResult } from '../../../types/license';
import { parseCanvasAiModelChoiceValue } from '../../../utils/canvasAiConfig';
import { findAiCatalogModel, getAiCatalogModels, hasServerAiCatalog } from '../../aiModelCapabilities';
import type { CanvasAiItemData } from '../../canvasModel';

type WorkflowImageModelPatch = Pick<CanvasAiItemData,
  'provider' | 'model' | 'providerChannelId' | 'credentialSource' | 'providerCandidates' | 'imageProtocol'
>;

type WorkflowImageModelResolution =
  | { ok: true; label: string; patch: WorkflowImageModelPatch }
  | { ok: false; availableModels: string[] };

const normalizeLabel = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase();

const readWorkflowImageModelOptions = (
  options: readonly RoundedSelectOption[],
  snapshot: CloudImageModelsResult | null | undefined,
) => {
  const catalog = hasServerAiCatalog(snapshot) ? getAiCatalogModels(snapshot, 'image') : [];
  const choices = options.flatMap(option => {
    if (option.disabled || option.hiddenInMenu || option.kind === 'action') return [];
    const choice = parseCanvasAiModelChoiceValue(option.value);
    if (!choice) return [];
    const model = findAiCatalogModel(catalog, choice.model);
    return model ? [{ label: option.label, choice, model }] : [];
  });
  const labels = Array.from(new Set(choices.map(option => option.label)));
  return { catalog, choices, labels };
};

export function listWorkflowImageModelLabels(
  options: readonly RoundedSelectOption[],
  snapshot: CloudImageModelsResult | null | undefined,
): string[] {
  return readWorkflowImageModelOptions(options, snapshot).labels;
}

export function resolveWorkflowImageModel(
  requested: string,
  options: readonly RoundedSelectOption[],
  snapshot: CloudImageModelsResult | null | undefined,
): WorkflowImageModelResolution {
  const { catalog, choices, labels } = readWorkflowImageModelOptions(options, snapshot);
  const label = normalizeLabel(requested);
  const isBanana21Shorthand = label === 'banana2.1' || label === 'banana 2.1';
  const requestedModel = findAiCatalogModel(catalog, requested);
  const matches = choices.filter(option => {
    if (isBanana21Shorthand) {
      return option.model.id === 'gemini-nano-banana-2-1'
        || normalizeLabel(option.model.displayName) === 'nano banana 2.1';
    }
    return requestedModel ? option.model.id === requestedModel.id : label === normalizeLabel(option.label);
  });
  if (matches.length !== 1) return { ok: false, availableModels: labels };

  const [match] = matches;
  const { provider, model, providerChannelId, source, providerCandidates } = match.choice;
  return {
    ok: true,
    label: match.label,
    patch: { provider, model, providerChannelId, credentialSource: source, providerCandidates, imageProtocol: undefined },
  };
}
