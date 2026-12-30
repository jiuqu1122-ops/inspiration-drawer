import { invoke } from '@tauri-apps/api/core';
import { isUncertainVideoSubmit, waitForWalletVideoRequest, WalletVideoRecoveryPendingError, type WalletVideoRequest, type WalletVideoTask } from './cloudVideoTasks';
import { getCanvasAiLookupRetryDelay, isCanvasAiLookupTerminalError } from './canvasAiTimedOutRecovery';
import { getChatAccountScope } from './chat/storage/chatAccountScope';
import { imageRecoveryFailure, imageTaskFailureMessage, isFailedImageReceipt, isMissingImageRequest } from './canvasImageOutputPlan';
import type {
  CanvasAiCredentialSource,
  CanvasAiModelCandidate,
  CanvasAiProvider,
  NewApiImageProtocol,
} from './canvasModel';
import type { AiCatalogModel,AiModelCapabilities } from '../types/license';
import { findAiCatalogModel,getChannelModelCapabilities,getImageAspectRatioOptionsForResolution,mergeAiModelCapabilities,normalizeCapabilityOption,normalizeVideoAspectRatioSelection,normalizeVideoDurationSelection,resolveEffectiveVideoResolution,resolveImageModelCapabilities,resolveVideoModelCapabilities,type ResolvedImageModelCapabilities,type ResolvedVideoModelCapabilities } from './aiModelCapabilities';

export type { NewApiImageProtocol } from './canvasModel';

export const OPENAI_COMPATIBLE_IMAGE_MODEL_DEFAULT = 'gpt-image-1';
export const OPENAI_COMPATIBLE_ENDPOINT_DEFAULT = 'https://api.openai.com/v1';
export const NEW_API_IMAGE_MODEL_DEFAULT = OPENAI_COMPATIBLE_IMAGE_MODEL_DEFAULT;
export const NEW_API_ENDPOINT_DEFAULT = '';
export const NEW_API_ENDPOINT_PLACEHOLDER = 'https://your-new-api.example.com/v1';
export const XAIS_CHAT_ENDPOINT_DEFAULT = 'https://xais.dchai.cn';
export const MIKOTO_ENDPOINT_DEFAULT = 'https://api.mikoto.vip';
export const MINIMAX_H3_VIDEO_MODEL = 'MiniMax-H3';
export const XAIS_CHAT_IMAGE_MODEL_DEFAULT = 'Xais Nano Pro_2K';
export const XAIS_CHAT_VIDEO_MODEL_DEFAULT = 'seedance2';
export const CANVAS_SEEDANCE_2_MODEL = 'seedance2';
export const CANVAS_SEEDANCE_2_FAST_MODEL = 'seedance2fast';
export const NEW_API_SEEDANCE_2_MODEL = 'SourceMix2.0';
export const NEW_API_SEEDANCE_2_FAST_MODEL = 'SourceMix2.0-fast';
export const KLING_VIDEO_MODEL = 'kling-video';
export const KLING_OMNI_VIDEO_MODEL = 'kling-omni-video';
export const SEEDANCE_2_REFERENCE_SLOTS = {
  imageSlots: 9,
  videoSlots: 3,
  audioSlots: 3,
} as const;

export const normalizeCloudWalletImageProvider = (
  provider?: CanvasAiImageProvider | string | null,
): 'new-api' | 'xais-chat' | 'openai-compatible' | 'custom' | undefined => {
  const normalized = String(provider || '').trim().toLowerCase();
  return normalized === 'new-api'
    || normalized === 'xais-chat'
    || normalized === 'openai-compatible'
    || normalized === 'custom'
    ? normalized
    : undefined;
};

export const normalizeCloudWalletVideoProvider = (
  provider?: CanvasAiImageProvider | string | null,
): 'new-api' | 'xais-chat' | 'mikoto' | 'minimax' | undefined => {
  const normalized = String(provider || '').trim().toLowerCase();
  return normalized === 'new-api' || normalized === 'xais-chat' || normalized === 'mikoto' || normalized === 'minimax'
    ? normalized
    : undefined;
};

export const NEW_API_GPT_IMAGE_2_MODEL = 'gpt-image-2';
export const NEW_API_NANO_BANANA_PRO_MODEL = 'gemini-3-pro-image';
export const NEW_API_NANO_BANANA_2_MODEL = 'gemini-3.1-flash-image';
export const BIGMODEL_NANO_BANANA_PRO_MODEL = 'gemini-3-pro-image-preview';
export const BIGMODEL_GPT_IMAGE_2_MODEL = 'gpt-image-2';
export const NEW_API_VIDEO_MODEL_DEFAULT = 'veo-3.1';
export const NEW_API_VIDEO_MODEL_OPTIONS = [
  { value: CANVAS_SEEDANCE_2_MODEL, label: 'Seedance 2.0' },
  { value: CANVAS_SEEDANCE_2_FAST_MODEL, label: 'Seedance fast' },
  { value: 'sora-2', label: 'Sora 2' },
  { value: 'veo-3.1', label: 'Veo 3.1' },
  { value: 'veo-3.1-fast', label: 'Veo 3.1 Fast' },
  { value: KLING_VIDEO_MODEL, label: 'Kling Video' },
  { value: KLING_OMNI_VIDEO_MODEL, label: 'Kling Omni Video' },
];
// The canvas exposes one public video model list regardless of the selected
// channel. Channel capabilities and model aliases decide the actual route.
export const MIKOTO_VIDEO_MODEL_OPTIONS = [...NEW_API_VIDEO_MODEL_OPTIONS];
export const CANVAS_AI_VIDEO_MODEL_OPTIONS = [
  ...NEW_API_VIDEO_MODEL_OPTIONS,
  { value: MINIMAX_H3_VIDEO_MODEL, label: 'MiniMax H3' },
];

export const getCanvasAiVideoProviderForModel = (model?: string | null): CanvasAiImageProvider => {
  const token = String(model || '').trim().toLowerCase().replace(/[\s_.-]+/g, '');
  if (token === 'minimaxh3') return 'minimax';
  return ['seedance2', 'seedance20'].includes(token) ? 'xais-chat' : 'new-api';
};

export const isSeedance20VideoModel = (model?: string | null) => {
  const value = String(model || '').trim().toLowerCase().replace(/[\s_.-]+/g, '');
  return value === 'seedance2'
    || value === 'seedance20'
    || value === 'seedance20fast'
    || value === 'sourcemix20'
    || value === 'sourcemix20fast';
};

export const isMiniMaxH3VideoModel = (model?: string | null) => (
  String(model || '').trim().toLowerCase().replace(/[\s_.-]+/g, '') === 'minimaxh3'
);

export const getMiniMaxH3VideoResolutionValues = (): string[] => ['768P', '2K'];

export const normalizeMiniMaxH3VideoResolution = (resolution?: string | null) => (
  String(resolution || '').trim().toUpperCase() === '2K' || String(resolution || '').trim().toLowerCase() === '1080p'
    ? '2K'
    : '768P'
);

export const isSeedanceLikeVideoModel = (model?: string | null) => (
  isSeedance20VideoModel(model) || isMiniMaxH3VideoModel(model)
);

export const getMikotoVideoResolutionValues = (model?: string | null): string[] => {
  const token = String(model || '').trim().toLowerCase().replace(/[\s_.-]+/g, '');
  return token.includes('seedance2fast')
    || token.includes('seedance20fast')
    || token.includes('sourcemix20fast')
    || token.includes('seedancefast')
    ? ['480p', '720p'] as const
    : ['720p', '1080p'] as const;
};

export const normalizeMikotoVideoResolution = (model?: string | null, resolution?: string | null) => {
  const values = getMikotoVideoResolutionValues(model);
  const requested = String(resolution || '').trim().toLowerCase();
  return (values as readonly string[]).includes(requested) ? requested : values[0];
};

export const getMikotoVideoDurationValues = (model?: string | null): number[] => (
  /kling/i.test(String(model || '')) ? [5, 10, 15] : Array.from({ length: 12 }, (_, index) => index + 4)
);

export const normalizeMikotoVideoDuration = (model?: string | null, duration?: number | null) => {
  const values = getMikotoVideoDurationValues(model);
  const requested = Math.round(Number(duration) || values[values.length - 1] || 15);
  return values.find(value => value >= requested) || values[values.length - 1] || 15;
};

export const getCanvasAiVideoModelOptionValue = (model?: string | null) => {
  const token = String(model || '').trim().toLowerCase().replace(/[\s_.-]+/g, '');
  if (token === 'minimaxh3') {
    return MINIMAX_H3_VIDEO_MODEL;
  }
  if (token === 'seedance2fast' || token === 'seedance20fast' || token === 'sourcemix20fast') {
    return CANVAS_SEEDANCE_2_FAST_MODEL;
  }
  if (token === 'seedance2' || token === 'seedance20' || token === 'sourcemix20') {
    return CANVAS_SEEDANCE_2_MODEL;
  }
  return String(model || '').trim();
};

export type CanvasAiVideoChannelSnapshot = {
  id?: string | null;
  name?: string | null;
  provider?: string | null;
  models?: readonly string[] | null;
  capabilities?: readonly string[] | null;
  modelCapabilities?: Record<string, AiModelCapabilities> | null;
  error?: string | null;
};

const normalizeVideoChannelProvider = (provider?: string | null): CanvasAiProvider | undefined => {
  const normalized = String(provider || '').trim().toUpperCase();
  if (normalized === 'MIKOTO') return 'mikoto';
  if (normalized === 'MINIMAX') return 'minimax';
  if (normalized === 'NEW_API' || normalized === 'NEW-API') return 'new-api';
  if (normalized === 'XAIS' || normalized === 'XAIS-CHAT') return 'xais-chat';
  if (normalized === 'BIGMODEL' || normalized === 'BIG-MODEL') return 'bigmodel';
  return undefined;
};

const videoModelForProvider = (provider: CanvasAiProvider, selectedModel: string) => {
  if (selectedModel === CANVAS_SEEDANCE_2_MODEL) {
    if (provider === 'new-api') return NEW_API_SEEDANCE_2_MODEL;
    if (provider === 'xais-chat' || provider === 'mikoto') return CANVAS_SEEDANCE_2_MODEL;
  }
  if (selectedModel === CANVAS_SEEDANCE_2_FAST_MODEL) {
    if (provider === 'new-api') return NEW_API_SEEDANCE_2_FAST_MODEL;
    if (provider === 'xais-chat' || provider === 'mikoto') return CANVAS_SEEDANCE_2_FAST_MODEL;
  }
  if (selectedModel === MINIMAX_H3_VIDEO_MODEL && provider === 'minimax') return MINIMAX_H3_VIDEO_MODEL;
  return selectedModel;
};

const providerSupportsPublicVideoModel = (provider: CanvasAiProvider, model: string) => {
  if (provider === 'new-api') return model !== MINIMAX_H3_VIDEO_MODEL;
  if (provider === 'mikoto') {
    return model === CANVAS_SEEDANCE_2_MODEL
      || model === CANVAS_SEEDANCE_2_FAST_MODEL
      || model === KLING_VIDEO_MODEL
      || model === KLING_OMNI_VIDEO_MODEL;
  }
  if (provider === 'xais-chat') return model === CANVAS_SEEDANCE_2_MODEL;
  if (provider === 'minimax') return model === MINIMAX_H3_VIDEO_MODEL;
  return false;
};

export const getCanvasAiVideoModelCandidates = (
  model?: string | null,
  source: CanvasAiCredentialSource = 'wallet',
  preferredProvider?: CanvasAiImageProvider | null,
  videoChannels?: readonly CanvasAiVideoChannelSnapshot[] | null,
  catalog?: readonly AiCatalogModel[] | null,
): CanvasAiModelCandidate[] => {
  const catalogModel = findAiCatalogModel(catalog, model);
  const selectedModel = catalogModel?.id || getCanvasAiVideoModelOptionValue(model);
  if (source === 'wallet' && videoChannels && videoChannels.length > 0) {
    const availableChannels = videoChannels
      .filter(channel => !channel.error)
      .map(channel => ({
        channel,
        provider: normalizeVideoChannelProvider(channel.provider),
      }))
      .filter((entry): entry is { channel: CanvasAiVideoChannelSnapshot; provider: CanvasAiProvider } => (
        !!entry.provider
          && (Boolean(catalogModel) || !entry.channel.capabilities || entry.channel.capabilities.some(capability => {
            const normalizedCapability = String(capability).toUpperCase();
            return normalizedCapability === 'VIDEO' || normalizedCapability === 'VIDEO_MINIMAX';
          }))
          && !!String(entry.channel.id || '').trim()
      ));
    if (availableChannels.length > 0) {
      const hasModelMetadata = availableChannels.some(({ channel }) => (
        Array.isArray(channel.models) && channel.models.some(modelId => String(modelId || '').trim())
      ));
      const compatibleChannels = availableChannels.filter(({ channel, provider }) => {
        if (catalogModel) {
          return (channel.models || []).some(routeModel => (
            findAiCatalogModel(catalog, routeModel)?.id === catalogModel.id
          ));
        }
        if (selectedModel === MINIMAX_H3_VIDEO_MODEL && provider !== 'minimax') return false;
        const channelModels = (channel.models || [])
          .map(value => String(value || '').trim())
          .filter(Boolean);
        if (channelModels.length > 0) {
          return channelModels.some(channelModel => (
            getCanvasAiVideoModelOptionValue(channelModel) === selectedModel
          ));
        }
        return providerSupportsPublicVideoModel(provider, selectedModel);
      });
      // Older wallet servers did not return channel model lists. Preserve
      // their priority order while still avoiding obviously incompatible XAIS
      // and Mikoto routes for models they do not expose.
      const isKnownPublicModel = NEW_API_VIDEO_MODEL_OPTIONS.some(option => option.value === selectedModel);
      const routedChannels = compatibleChannels.length > 0
        ? compatibleChannels
        : (hasModelMetadata || isKnownPublicModel ? [] : availableChannels);
      // The wallet service already returns channels in quota-manager priority
      // order. Keep that order authoritative; `preferredProvider` is only a
      // compatibility hint for the fallback path without channel snapshots.
      return routedChannels.map(({ channel, provider }) => ({
        source,
        provider,
        model: catalogModel
          ? (channel.models || []).find(routeModel => (
            findAiCatalogModel(catalog, routeModel)?.id === catalogModel.id
          )) || selectedModel
          : videoModelForProvider(provider, selectedModel),
        canonicalModelId: catalogModel?.id,
        displayName: catalogModel?.displayName,
        providerChannelId: String(channel.id).trim(),
        providerChannelName: String(channel.name || '').trim() || undefined,
        capabilities: channel.capabilities ? [...channel.capabilities].map(value => String(value).toUpperCase()) : undefined,
        modelCapabilities: mergeAiModelCapabilities(
          catalogModel?.capabilities,
          getChannelModelCapabilities(
            channel as CanvasAiVideoChannelSnapshot & { modelCapabilities?: Record<string, AiModelCapabilities> },
            (channel.models || []).find(routeModel => findAiCatalogModel(catalog, routeModel)?.id === catalogModel?.id),
            catalogModel?.id,
          ),
        ),
      }));
    }
  }
  if (catalogModel) {
    return [{
      source,
      provider: preferredProvider || 'new-api',
      model: catalogModel.id,
      canonicalModelId: catalogModel.id,
      displayName: catalogModel.displayName,
      modelCapabilities: catalogModel.capabilities,
    }];
  }
  if (preferredProvider === 'mikoto' && selectedModel && providerSupportsPublicVideoModel(preferredProvider, selectedModel)) {
    return [{ source, provider: 'mikoto', model: selectedModel }];
  }
  if (selectedModel === MINIMAX_H3_VIDEO_MODEL) {
    return [{ source, provider: 'minimax', model: MINIMAX_H3_VIDEO_MODEL }];
  }
  if (selectedModel === CANVAS_SEEDANCE_2_MODEL) {
    return [
      { source, provider: 'new-api', model: NEW_API_SEEDANCE_2_MODEL },
      { source, provider: 'xais-chat', model: XAIS_CHAT_VIDEO_MODEL_DEFAULT },
    ];
  }
  if (selectedModel === CANVAS_SEEDANCE_2_FAST_MODEL) {
    return [{ source, provider: 'new-api', model: NEW_API_SEEDANCE_2_FAST_MODEL }];
  }
  return selectedModel
    ? [{ source, provider: getCanvasAiVideoProviderForModel(selectedModel), model: selectedModel }]
    : [];
};

const normalizeVideoModelToken = (model?: string | null) => (
  String(model || '').trim().toLowerCase().replace(/[\s_.-]+/g, '')
);

/**
 * Drop persisted video routes that belong to a different public model.
 * Nodes can retain candidates after their model is changed, so trusting the
 * saved array would allow a MiniMax H3 request to fall through to Seedance or
 * another channel.
 */
export const filterCanvasAiVideoModelCandidates = (
  model: string | null | undefined,
  candidates: readonly CanvasAiModelCandidate[] | null | undefined,
) => {
  const selectedModel = getCanvasAiVideoModelOptionValue(model);
  const selectedToken = normalizeVideoModelToken(selectedModel);
  if (!selectedToken) return [];
  return (candidates || []).filter(candidate => {
    if (candidate.canonicalModelId) return candidate.canonicalModelId === String(model || '').trim();
    const provider = String(candidate.provider || '').trim().toLowerCase();
    const candidateModel = getCanvasAiVideoModelOptionValue(candidate.model);
    if (normalizeVideoModelToken(candidateModel) !== selectedToken) return false;
    if (selectedToken === 'minimaxh3') return provider === 'minimax';
    return providerSupportsPublicVideoModel(provider as CanvasAiProvider, selectedModel);
  });
};

export const NEW_API_IMAGE_RESPONSE_FORMAT = 'url';
export const CANVAS_AI_IMAGE_TASK_TIMEOUT_MINUTES = 15;
export const CANVAS_AI_IMAGE_TASK_TIMEOUT_MS = CANVAS_AI_IMAGE_TASK_TIMEOUT_MINUTES * 60 * 1000;
export const CANVAS_AI_VIDEO_TASK_TIMEOUT_MINUTES = 30;
export const CANVAS_AI_VIDEO_TASK_TIMEOUT_MS = CANVAS_AI_VIDEO_TASK_TIMEOUT_MINUTES * 60 * 1000;
export const NEW_API_IMAGE_REQUEST_TIMEOUT_SECS = CANVAS_AI_IMAGE_TASK_TIMEOUT_MS / 1000;
export const NEW_API_IMAGE_TASK_MAX_WAIT_MS = CANVAS_AI_IMAGE_TASK_TIMEOUT_MS;
export const NEW_API_IMAGE_TASK_POLL_INTERVAL_MS = 3000;

export const OPENAI_COMPATIBLE_IMAGE_MODEL_OPTIONS = [
  { value: OPENAI_COMPATIBLE_IMAGE_MODEL_DEFAULT, label: 'gpt-image-1' },
  { value: 'dall-e-3', label: 'DALL-E 3' },
  { value: 'dall-e-2', label: 'DALL-E 2' },
];

export const NEW_API_IMAGE_MODEL_OPTIONS = [
  { value: NEW_API_NANO_BANANA_PRO_MODEL, label: 'Nano Banana Pro' },
  { value: NEW_API_NANO_BANANA_2_MODEL, label: 'Nano Banana 2' },
  { value: NEW_API_GPT_IMAGE_2_MODEL, label: 'GPT Image 2' },
  { value: NEW_API_IMAGE_MODEL_DEFAULT, label: 'gpt-image-1' },
  { value: 'dall-e-3', label: 'DALL-E 3' },
  { value: 'dall-e-2', label: 'DALL-E 2' },
];

export const XAIS_CHAT_IMAGE_MODEL_OPTIONS = [
  { value: XAIS_CHAT_IMAGE_MODEL_DEFAULT, label: 'Nano Banana Pro 2K' },
  { value: 'Xais Nano Pro_4K', label: 'Nano Banana Pro 4K' },
  { value: 'Xais Nano2_2K', label: 'Nano Banana 2 2K' },
  { value: 'Xais Nano2_4K', label: 'Nano Banana 2 4K' },
  { value: 'Xais Img2_2K', label: 'Image2 2K' },
  { value: 'Xais Img2_4K', label: 'Image2 4K' },
  { value: 'Xais Img2_2K(高画质)', label: 'Img2 2K H' },
  { value: 'Xais Img2_4K(高画质)', label: 'Img2 4K H' },
];

export const XAIS_CHAT_VIDEO_MODEL_OPTIONS = [
  { value: XAIS_CHAT_VIDEO_MODEL_DEFAULT, label: 'seedance2.0(支持真人上传)' },
];

export const CANVAS_AI_PROVIDER_OPTIONS = [
  { value: 'mikoto', label: 'Mikoto' },
  { value: 'bigmodel', label: 'Bigmodel' },
  { value: 'xais-chat', label: 'Xais / DCHAI 中转' },
  { value: 'new-api', label: 'New API 中转' },
  { value: 'openai-compatible', label: 'OpenAI Compatible' },
  { value: 'custom', label: '自定义 Gateway' },
] as const;

export const CANVAS_AI_VIDEO_PROVIDER_OPTIONS = [
  { value: 'mikoto', label: 'Mikoto' },
  { value: 'minimax', label: 'MiniMax' },
  { value: 'xais-chat', label: 'Xais / DCHAI 中转' },
  { value: 'new-api', label: 'New API 中转' },
] as const;

export type CanvasAiImageProvider = CanvasAiProvider;

export const resolveCanvasAiReferenceProvider = (
  runtimeProvider: CanvasAiImageProvider | null | undefined,
  nodeProvider: CanvasAiImageProvider | null | undefined,
  fallbackProvider: CanvasAiImageProvider,
) => runtimeProvider || nodeProvider || fallbackProvider;

export const mergeCanvasAiReferenceSourceItems = <T extends { id: string }>(
  currentItems: T[],
  runtimeItems: T[],
) => {
  const itemsById = new Map(currentItems.map(item => [item.id, item]));
  runtimeItems.forEach(item => itemsById.set(item.id, item));
  return Array.from(itemsById.values());
};

export type NewApiImageModelFamily = 'nano-banana-pro' | 'nano-banana-2' | 'nano-banana-lite';
export type CanvasAiImageResolution = '1k' | '2k' | '4k' | '8k';
export const CANVAS_AI_NANO_BANANA_DUAL_2K_CAPABILITY = 'IMAGE_NANO_BANANA_DUAL_2K';
export const CANVAS_AI_NANO_BANANA_PRO_FAST_CAPABILITY = 'IMAGE_NANO_BANANA_PRO_FAST';
export const CANVAS_AI_NANO_BANANA_2_FAST_CAPABILITY = 'IMAGE_NANO_BANANA_2_FAST';
const LEGACY_NANO_BANANA_PRO_1K_CAPABILITY = 'IMAGE_NANO_BANANA_PRO_1K';

const normalizeCanvasAiCapabilities = (capabilities?: readonly string[] | null) => (
  new Set((capabilities || []).map(value => String(value).trim().toUpperCase()).filter(Boolean))
);

const hasFullNanoBananaProCapability = (capabilities: ReadonlySet<string>) => (
  capabilities.has('IMAGE')
  || capabilities.has('IMAGE_NANO_BANANA_PRO')
  || capabilities.has('IMAGE_NANO_BANANA')
);

const hasFullNanoBanana2Capability = (capabilities: ReadonlySet<string>) => (
  capabilities.has('IMAGE') || capabilities.has('IMAGE_NANO_BANANA_2')
);

const hasNanoBananaDual2KCapability = (capabilities: ReadonlySet<string>) => (
  capabilities.has(CANVAS_AI_NANO_BANANA_DUAL_2K_CAPABILITY)
  || capabilities.has(LEGACY_NANO_BANANA_PRO_1K_CAPABILITY)
);

const hasFastNanoBananaCapability = (
  family: 'nano-banana-pro' | 'nano-banana-2',
  capabilities?: readonly string[] | null,
  channelName?: string | null,
) => {
  const normalized = normalizeCanvasAiCapabilities(capabilities);
  const explicit = family === 'nano-banana-pro'
    ? CANVAS_AI_NANO_BANANA_PRO_FAST_CAPABILITY
    : CANVAS_AI_NANO_BANANA_2_FAST_CAPABILITY;
  if (normalized.has(explicit)) return true;
  // Accept capability spellings used by older quota-manager deployments.
  const familyToken = family === 'nano-banana-pro' ? 'PRO' : '2';
  if (Array.from(normalized).some(value => (
    value.includes('FAST')
      && value.includes('BANANA')
      && (familyToken === 'PRO' ? value.includes('PRO') : value.includes('2'))
  ))) return true;
  return /高速|稳定高速|high[\s_-]*speed|stable[\s_-]*fast|\bfast\b|\bturbo\b/i.test(String(channelName || ''));
};

const toImageModelToken = (model?: string | null) => (
  String(model || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '')
);

export const getNewApiImageModelFamily = (model?: string | null): NewApiImageModelFamily | null => {
  const token = toImageModelToken(model).replace(/preview/g, '');
  const geminiIndex = token.indexOf('gemini');
  if (geminiIndex < 0) return null;
  if (token.includes('lite') && token.includes('image')) return 'nano-banana-lite';
  const signature = token.slice(geminiIndex + 'gemini'.length);
  const isGemini3 = /^3/.test(signature) || /^image3/.test(signature);
  if (!isGemini3) return null;
  if (signature.includes('flash')) return 'nano-banana-2';
  if (signature.includes('pro')) return 'nano-banana-pro';
  return null;
};

export const getNewApiImageModelDisplayName = (model?: string | null) => {
  const value = String(model || '').trim();
  const family = getNewApiImageModelFamily(value);
  if (family === 'nano-banana-pro') return 'Nano Banana Pro';
  if (family === 'nano-banana-2') return 'Nano Banana 2';
  if (family === 'nano-banana-lite') return 'Nano Banana Lite 1K';
  if (toImageModelToken(value).includes('gptimage2')) return 'GPT Image 2';
  return value;
};

export const getDefaultNewApiImageProtocol = (
  _model?: string | null,
  hasInputImages = false,
): NewApiImageProtocol => hasInputImages ? 'images_edits' : 'images_generations';

export const isGptImage2LikeModel = (model?: string | null) => {
  const token = toImageModelToken(model);
  return token.includes('gptimage2') || token === 'gptimagemedium' || token === 'image2';
};

const supportsNewApiImageFamilyResolution = (model?: string | null) => {
  const family = getNewApiImageModelFamily(model);
  return family === 'nano-banana-pro' || family === 'nano-banana-2';
};

export const isLikelyNewApiVideoModel = (model?: string | null) => {
  const normalized = String(model || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return /(?:^|-)(video|sora|veo|seedance|sourcemix|kling|hailuo|minimax|runway|luma|pixverse|vidu|jimeng)(?:$|-|\d)/.test(normalized)
    || /(?:image2video|text2video|i2v|t2v|wan\d.*video|video.*wan\d)/.test(normalized);
};

export const normalizeCanvasAiImageResolution = (resolution?: string | null): CanvasAiImageResolution => (
  String(resolution || '').trim().toLowerCase() === '1k'
    ? '1k'
    : String(resolution || '').trim().toLowerCase() === '4k' ? '4k'
      : String(resolution || '').trim().toLowerCase() === '8k' ? '8k' : '2k'
);

export const supportsCanvasAiImageResolution = (
  provider?: string | null,
  model?: string | null,
  capabilities?: readonly string[] | null,
) => {
  const family = getCanvasAiImageModelFamily(provider, model);
  const normalizedCapabilities = normalizeCanvasAiCapabilities(capabilities);
  if (family === 'gpt-image-2'
    && normalizedCapabilities.has('IMAGE_GPT_1K')
    && !normalizedCapabilities.has('IMAGE_GPT')
    && !normalizedCapabilities.has('IMAGE')) return true;
  return family === 'nano-banana-pro'
    || family === 'nano-banana-2'
    || family === 'gpt-image-2'
    || family === 'gpt-image-2-h';
};

export const isOpenAiLikeCanvasAiProvider = (provider?: string | null) => (
  provider === 'openai-compatible'
  || provider === 'new-api'
  || provider === 'mikoto'
  || provider === 'bigmodel'
  || provider === 'custom'
);

export type CanvasAiBaseImageOptions = {
  cloudWallet?: boolean;
  prompt: string;
  negativePrompt?: string;
  preserveReferenceIdentity?: boolean;
  model?: string;
  inputImages?: string[];
  maskImage?: string;
  aspectRatio?: string;
  resolution?: string;
  outputFormat?: string;
  count?: number;
  imageCapabilities?: ResolvedImageModelCapabilities;
  quality?: string;
  videoCapabilities?: ResolvedVideoModelCapabilities;
};

type CloudImageGenerationResult = {
  images: string[];
  provider: string;
  model: string;
  chargedCredits: string;
  maskApplied?: boolean;
};

export type CloudImageGenerationLookup = {
  status: 'pending' | 'reserved' | 'processing' | 'succeeded' | 'failed' | 'refunded' | string;
  completedAt?: number | null;
  confirmationRequired?: boolean;
  recoveryStatus?: string;
  images: string[];
  provider?: string;
  providerChannelId?: string;
  providerChannelName?: string;
  model?: string;
  chargedCredits?: string;
  maskApplied?: boolean;
  error?: { code?: string; message?: string; httpStatus?: number | null } | null;
};

const CLOUD_WALLET_IMAGE_RECOVERY_POLL_INTERVAL_MS = 2_500;
const CLOUD_WALLET_IMAGE_RECOVERY_WINDOW_MS = 90_000;
const CLOUD_WALLET_IMAGE_LOOKUP_RESULT_STATUSES = new Set([
  'succeeded',
  'success',
  'completed',
  'complete',
  'finished',
  'done',
  'failed',
  'failure',
  'error',
]);

const shouldReconcileCloudWalletImageError = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error || '');
  if (isMissingImageRequest(message)) return true;
  if (/HTTP\s*408\b|该生图请求已经提交过|该生图重试已经由另一个请求接管/i.test(message)) return true;
  if (/(?:duplicate_request|request already submitted|already been submitted|璇ョ敓鍥捐姹傚凡缁忔彁浜よ繃)/i.test(message)) {
    return true;
  }
  if (/AMBIGUOUS_SUBMIT|IMAGE_TASK_RECOVERY_REQUIRED|IMAGE_RESULT_PERSISTENCE_FAILED/i.test(message)) return true;
  // Native exposes the wallet's pre-submission 429 by code, without the HTTP status.
  if (/^rate_limit_exceeded\b/i.test(message.trim())) return false;
  return !/(?:mask_unsupported|invalid_request|license_missing|cloud_account_required|unauthorized|invalid api key|invalid token|insufficient_credits|HTTP\s*4\d\d|upstream\s+error\s*:\s*(?:400|401|403|422)\b|图片\s*URL\s*不符合安全策略|Image URL is blocked|IMAGE_TASK_FAILED)/i.test(message);
};

class CloudWalletImageTerminalError extends Error {
  readonly code = 'CLOUD_IMAGE_TERMINAL_FAILURE';
}

class MissingCloudImageRequest extends CloudWalletImageTerminalError {}

class CloudWalletImageConfirmationError extends Error {
  readonly code = 'IMAGE_TASK_RECOVERY_REQUIRED';
}

export const getCloudWalletImageLookupImages = (
  lookup?: Pick<CloudImageGenerationLookup, 'status' | 'images'> | null,
) => {
  const status = String(lookup?.status || '').trim().toLowerCase();
  if (!CLOUD_WALLET_IMAGE_LOOKUP_RESULT_STATUSES.has(status)) return [];
  return Array.from(new Set((lookup?.images || [])
    .map(value => String(value || '').trim())
    .filter(Boolean)));
};

export const getCloudWalletImageGenerationByRequest = async (
  clientRequestId: string,
  expectedAccountKey = getChatAccountScope(),
) => invoke<CloudImageGenerationLookup>('get_cloud_image_generation_by_request', {
  clientRequestId: clientRequestId.trim(),
  ...(expectedAccountKey && { expectedAccountKey }),
});

/** The video status command is deliberately kept as a raw response.  Older
 * server receipts and newer root envelopes use different nesting, so callers
 * should pass it through getCloudWalletVideoDeliveredResults before creating
 * a canvas output. */
export const getCloudWalletVideoStatus = async (
  taskId: string,
  clientRequestId?: string,
) => invoke<unknown>('get_cloud_video_status', {
  taskId: taskId.trim(),
  ...(clientRequestId?.trim() ? { clientRequestId: clientRequestId.trim() } : {}),
});

export const getCloudWalletVideoByRequest = async (clientRequestId: string) => {
  const id = clientRequestId.trim();
  const receipt = await invoke<WalletVideoRequest>('get_cloud_video_by_request', { clientRequestId: id });
  if (receipt?.clientRequestId !== id || !Array.isArray(receipt.tasks)
    || !['processing', 'succeeded', 'failed'].includes(receipt.status)
    || receipt.tasks.some(task => !task || !task.taskId || !Number.isInteger(task.outputIndex)
      || task.outputIndex < 0 || !['processing', 'succeeded', 'failed'].includes(task.status))) {
    throw new Error('cloud_invalid_response: 视频请求回执无效');
  }
  return receipt;
};

const watchedWalletVideoRequests = new Set<string>();
export const isCloudWalletVideoRequestWatched = (clientRequestId: string) =>
  watchedWalletVideoRequests.has(clientRequestId);

export const getWalletVideoTaskResult = (task: WalletVideoTask) => (
  task.status === 'succeeded' && typeof task.resultUrl === 'string' && isCloudWalletVideoResultSource(task.resultUrl)
    ? task.resultUrl : undefined
);

export const getHistoricalWalletVideoResult = (request: WalletVideoRequest, outputIndex: number) => {
  const source = request.results?.[outputIndex];
  return typeof source === 'string' && isCloudWalletVideoResultSource(source) ? source : undefined;
};

type CloudVideoGenerationResult = {
  requestId?: string | null;
  results: unknown[];
  provider: string;
  model: string;
  chargedCredits: string;
};

const generateCloudWalletImages = async (options: CanvasAiImageOptions) => {
  options.signal?.throwIfAborted();
  const clientRequestId = options.clientRequestId?.trim()
    || `canvas-image-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const model = String(options.model || '').trim();
  let finished = false;
  try {
    const outputFormat = options.outputFormat === 'gif' ? 'gif' : options.imageCapabilities?.outputFormats.length
      ? normalizeCapabilityOption(
        options.imageCapabilities.outputFormats,
        options.outputFormat,
        options.imageCapabilities.outputFormats[0],
      )
      : normalizeOutputFormat(options.outputFormat);
    const aspectRatio = resolveCloudWalletImageAspectRatio(
      options.aspectRatio,
      options.imageCapabilities,
      options.resolution,
    );
    console.info('[cloud_wallet_image_request]', {
      clientRequestId,
      model,
      resolution: options.resolution?.trim() || undefined,
      aspectRatio,
    });
    const inputImages = (options.inputImages || []).filter(Boolean).slice(
      0, options.imageCapabilities?.referenceImageLimit ?? (options.provider === 'new-api' ? 9 : 8),
    );
    if (options.maskImage && !inputImages.length) throw new Error('Mask 编辑需要至少一张基础参考图。');
    const expectedAccountKey = getChatAccountScope();
    const identity = expectedAccountKey ? { expectedAccountKey } : {};
    const payload = {
      ...identity,
      request: {
        clientRequestId,
        model,
        prompt: options.prompt.trim(),
        negativePrompt: options.negativePrompt?.trim() || undefined,
        inputImages,
        maskImage: options.maskImage || undefined,
        aspectRatio,
        resolution: options.resolution?.trim() || undefined,
        outputFormat,
        quality: options.imageCapabilities?.supportedQualities.length
          ? normalizeCapabilityOption(options.imageCapabilities.supportedQualities, options.quality, options.imageCapabilities.supportedQualities[0]) : undefined,
        background: outputFormat.toLowerCase() === 'png'
          && (options.imageCapabilities?.source !== 'server'
            || options.imageCapabilities.supportsTransparentBackground)
          ? 'transparent'
          : undefined,
        count: Math.max(1, Math.min(options.imageCapabilities?.maxOutputs ?? 4, Math.round(options.count || 1))),
      },
    };
    const startedAt = Date.now();
    const trackOriginal = options.trackImageReceiptUntil !== undefined;
    const deadline = options.trackImageReceiptUntil ?? startedAt + CANVAS_AI_IMAGE_TASK_TIMEOUT_MS;
    options.signal?.throwIfAborted();
    if (startedAt >= deadline) throw new Error('图片任务准备超时，未提交');
    // The POST and lookup may both complete. Report one settled receipt per
    // wallet request even if it produced multiple images or local caching fails.
    let reported = false;
    const reportCharge = (credits?: string) => {
      if (reported || credits == null || !options.onImageCharge) return;
      reported = true;
      try { options.onImageCharge(clientRequestId, credits); }
      catch (error) { console.warn('更新生图积分显示失败', error); }
    };
    let submittedResponseAt: number | undefined;
    let requestError: unknown;
    const submit = () => invoke<CloudImageGenerationResult>('generate_cloud_images', payload).then(result => {
      submittedResponseAt = Date.now();
      if (result.images?.length) reportCharge(result.chargedCredits);
      return Array.from(new Set((result.images || []).map(image => image.trim()).filter(Boolean)));
    }, error => {
      submittedResponseAt = Date.now();
      const message = getErrorMessage(error);
      if (/^(?:HTTP\s*502[:\s]*)?(?:image_channel_failed|cloud_account_changed)\b/i.test(message.trim())) {
        throw new CloudWalletImageTerminalError(imageTaskFailureMessage(message));
      }
      if (!shouldReconcileCloudWalletImageError(error)) throw error;
      requestError = error;
      return [];
    });
    // The POST and lookup observe the same paid job. Either may deliver first.
    // A slow POST or an empty receipt must not stop read-side reconciliation.
    const reconcile = async (): Promise<string[]> => {
      await delay(1_200);
      let observedJob = false;
      let missingCount = 0;
      let recoveryAttempts = 0;
      let recoveryFinished = false;
      let recoveryFailure: string | undefined;
      let confirmationSince: number | undefined;
      while (!finished && Date.now() < deadline) {
        options.signal?.throwIfAborted();
        const slowJob = Date.now() - startedAt >= CLOUD_WALLET_IMAGE_RECOVERY_WINDOW_MS;
        let nextPollMs = CLOUD_WALLET_IMAGE_RECOVERY_POLL_INTERVAL_MS * (slowJob ? 3 : 1);
        try {
          const afterSubmission = submittedResponseAt !== undefined;
          let lookup: CloudImageGenerationLookup;
          try {
            lookup = await getCloudWalletImageGenerationByRequest(clientRequestId, expectedAccountKey);
          } catch (error) {
            if (finished) return [];
            const message = getErrorMessage(error);
            if (isMissingImageRequest(message)) {
              // A GET can beat the original POST. Never replay an observed task.
              if (trackOriginal) nextPollMs = Math.max(nextPollMs, getCanvasAiLookupRetryDelay(error));
              else if (afterSubmission && ++missingCount >= 3) {
                const failure = imageTaskFailureMessage(message);
                if (observedJob) throw new CloudWalletImageTerminalError(failure);
                throw new MissingCloudImageRequest(failure);
              }
              await delay(Math.min(nextPollMs, Math.max(0, deadline - Date.now())));
              continue;
            }
            missingCount = 0;
            const failure = imageRecoveryFailure(message);
            if (failure) throw new CloudWalletImageTerminalError(failure);
            throw error;
          }
          if (finished) return [];
          options.signal?.throwIfAborted();
          missingCount = 0;
          observedJob = true;
          if (lookup.confirmationRequired && lookup.recoveryStatus === 'manual_confirmation_required'
            && !isFailedImageReceipt(lookup.status)
            && !recoveryFinished && !getCloudWalletImageLookupImages(lookup).length) {
            // The recovery endpoint only resumes the journaled provider task by ID.
            recoveryAttempts += 1;
            try {
              lookup = await invoke<CloudImageGenerationLookup>('recover_cloud_image_generation', { clientRequestId, ...identity });
              recoveryFinished = true;
            } catch (error) {
              if (finished) return [];
              options.signal?.throwIfAborted();
              const detail = getErrorMessage(error);
              if (trackOriginal && isMissingImageRequest(detail)) throw error;
              recoveryFailure = imageRecoveryFailure(detail);
              // The shared recovery endpoint has its own rate limit. Back off and
              // check the receipt again before resuming, never send a new job.
              if ((trackOriginal || recoveryAttempts < 3) && /^(?:rate_limit_exceeded|cloud_unavailable|cloud_network_error)\b|HTTP\s*(?:408|429|5\d\d)\b/i.test(detail)
                && !/IMAGE_TASK_RECOVERY_REQUIRED/i.test(detail)) throw error;
              recoveryFinished = true;
            }
            if (finished) return [];
            options.signal?.throwIfAborted();
          }
          const images = getCloudWalletImageLookupImages(lookup);
          if (images.length) {
            if (/^(?:succeeded|success|completed|complete|finished|done)$/i.test(lookup.status)) reportCharge(lookup.chargedCredits);
            if (options.maskImage && lookup.maskApplied !== true) {
              throw new CloudWalletImageTerminalError('mask_unsupported: 云端任务查询未确认 Mask 已应用，拒绝接受该图片结果。');
            }
            return images;
          }
          if (isFailedImageReceipt(lookup.status)) {
            throw new CloudWalletImageTerminalError(imageTaskFailureMessage(lookup.error?.message?.trim()
              || (requestError ? getErrorMessage(requestError) : ''), lookup.error?.code));
          }
          if (lookup.confirmationRequired && lookup.recoveryStatus === 'manual_confirmation_required') {
            // An inconclusive lookup can arrive before the original submission
            // response. Keep that response eligible to win this request's race.
            confirmationSince ??= Date.now();
            if (submittedResponseAt !== undefined || Date.now() - confirmationSince >= CLOUD_WALLET_IMAGE_RECOVERY_WINDOW_MS) {
              if (recoveryFailure) throw new CloudWalletImageTerminalError(recoveryFailure);
              if (!trackOriginal) throw new CloudWalletImageConfirmationError('IMAGE_TASK_RECOVERY_REQUIRED: 云端暂时无法确认原任务结果。');
            }
            nextPollMs = Math.max(nextPollMs, 8_000);
          } else {
            confirmationSince = undefined;
          }
        } catch (error) {
          options.signal?.throwIfAborted();
          if (error instanceof CloudWalletImageTerminalError || error instanceof CloudWalletImageConfirmationError) throw error;
          if (isCanvasAiLookupTerminalError(error)) return [];
          nextPollMs = Math.max(nextPollMs, getCanvasAiLookupRetryDelay(error));
        }
        if (!trackOriginal && !observedJob && submittedResponseAt !== undefined && Date.now() - submittedResponseAt >= CLOUD_WALLET_IMAGE_RECOVERY_WINDOW_MS) break;
        await delay(Math.min(nextPollMs, Math.max(0, deadline - Date.now())));
      }
      if (!finished) throw new CloudWalletImageConfirmationError('IMAGE_TASK_RECOVERY_REQUIRED: 原生图请求尚未取得可用图片。');
      return [];
    };
    const attempt = async () => {
      const direct = submit();
      const lookupResult = reconcile();
      const first = await Promise.race([direct, lookupResult]);
      if (first.length) return first;
      const [submitted, recovered] = await Promise.all([direct, lookupResult]);
      if (!submitted.length && !recovered.length) {
        throw new CloudWalletImageConfirmationError('IMAGE_TASK_RECOVERY_REQUIRED: 原生图请求尚未取得可用图片。');
      }
      return submitted.length ? submitted : recovered;
    };
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof MissingCloudImageRequest)) throw error;
      // Only an unacknowledged submission may be replayed. Reuse the exact
      // payload, idempotency key, account and overall deadline, at most once.
      const reason = requestError ? getErrorMessage(requestError) : '';
      if (!expectedAccountKey || getChatAccountScope() !== expectedAccountKey || Date.now() >= deadline
        || options.canReplayMissingImage?.() === false
        || !payload.request.model || !payload.request.prompt
        || (!isMissingImageRequest(reason) && !/^(?:cloud_unavailable|cloud_network_error|cloud_invalid_response|(?:cloud_request_failed:\s*)?HTTP\s*(?:408|5\d\d))\b/i.test(reason))) throw error;
      options.signal?.throwIfAborted();
      submittedResponseAt = undefined;
      requestError = undefined;
      return await attempt();
    }
  } catch (error) {
    throw new Error(getErrorMessage(error));
  } finally {
    finished = true;
  }
};

const generateCloudWalletVideos = async (options: CanvasAiVideoOptions) => {
  const clientRequestId = options.clientRequestId?.trim()
    || `canvas-video-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const requestCount = Math.max(1, Math.min(options.videoCapabilities?.maxOutputs ?? 4, Math.round(options.count || 1)));
  const serverDriven = options.videoCapabilities?.source === 'server';
  const isSeedanceLike = !serverDriven && isSeedanceLikeVideoModel(options.model);
  const isFirstLastFrame = options.inputMode === 'FLF'
    && (options.videoCapabilities?.firstLastFrame ?? true);
  const inputImages = (options.inputImages || []).filter(Boolean);
  const inputVideos = (options.inputVideos || []).filter(Boolean);
  const inputAudios = (options.inputAudios || []).filter(Boolean);
  const referenceError = validateCanvasAiVideoReferences(
    options.model,
    options.inputMode,
    inputImages.length,
    options.videoCapabilities,
    inputVideos.length,
    inputAudios.length,
  );
  if (referenceError) throw new Error(referenceError);
  if (watchedWalletVideoRequests.has(clientRequestId)) throw new WalletVideoRecoveryPendingError();
  watchedWalletVideoRequests.add(clientRequestId);
  try {
    const generationDeadline = Date.now() + (options.timeoutSecs ?? 25 * 60) * 1000;
    const duration = serverDriven
      ? normalizeVideoDurationSelection(options.videoCapabilities!, options.duration)
      : options.duration;
    const resolution = serverDriven
      ? resolveEffectiveVideoResolution(options.videoCapabilities!, options.resolution)
      : options.resolution?.trim() || undefined;
    if (serverDriven && options.videoCapabilities!.resolutions.length > 0 && !resolution) {
      throw new Error('该模型未配置默认分辨率，请先选择分辨率');
    }
    const aspectRatio = serverDriven
      ? normalizeVideoAspectRatioSelection(options.videoCapabilities!, options.aspectRatio)
      : String(options.aspectRatio || '16:9');
    const result = await invoke<CloudVideoGenerationResult>('generate_cloud_videos', {
      request: {
        clientRequestId,
        model: String(options.model || '').trim(),
        prompt: options.prompt.trim(),
        inputImages: inputImages.slice(0, isFirstLastFrame
          ? 2
          : options.videoCapabilities?.referenceImages ?? (isSeedanceLike ? 9 : 8)),
        inputVideos: !isFirstLastFrame
          ? inputVideos.slice(0, options.videoCapabilities?.referenceVideos ?? (isSeedanceLike ? 3 : 0))
          : [],
        inputAudios: !isFirstLastFrame
          ? inputAudios.slice(0, options.videoCapabilities?.referenceAudios ?? (isSeedanceLike ? 3 : 0))
          : [],
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(resolution ? { resolution } : {}),
        ...(duration !== undefined ? { duration } : {}),
        inputMode: isFirstLastFrame ? 'FLF' : 'REF',
        count: requestCount,
      },
    }).catch((error: unknown) => {
      if (isUncertainVideoSubmit(error)) return null;
      throw error;
    });
    if (!result || result.requestId) {
      const request = await waitForWalletVideoRequest({
        lookup: () => getCloudWalletVideoByRequest(clientRequestId),
        wait: delay,
        deadline: generationDeadline,
      });
      const output = request.tasks.length
        ? [...request.tasks].sort((a, b) => a.outputIndex - b.outputIndex)
          .map(getWalletVideoTaskResult).filter((source): source is string => Boolean(source))
        : (request.results ?? []).filter((value): value is string =>
          typeof value === 'string' && isCloudWalletVideoResultSource(value));
      if (output.length) return output.slice(0, requestCount);
      if (request.status === 'succeeded' && (!request.tasks.length || request.tasks.some(task => task.status !== 'failed'))) {
        throw new WalletVideoRecoveryPendingError();
      }
      throw new Error(request.error || request.tasks.find(task => task.error)?.error || '视频生成失败');
    }
    const directOutput: string[] = [];
    const taskIds: string[] = [];
    const taskOutputById = new Map<string, string[]>();
    const initialTaskStatuses = new Map<string, unknown>();
    for (const item of result.results || []) {
      const taskId = getTaskIdFromResponse(item);
      const currentTask = taskId ? selectCloudWalletVideoTaskPayload(item, taskId) : item;
      if (isNewApiVideoResultReady(currentTask)) {
        const ready = collectVideoStrings(currentTask);
        if (taskId) taskOutputById.set(taskId, ready);
        else directOutput.push(...ready);
      }
      if (taskId) {
        if (!taskIds.includes(taskId)) taskIds.push(taskId);
        initialTaskStatuses.set(taskId, currentTask);
      }
    }
    if (taskIds.length === 1) {
      try {
        await options.onLegacyTaskId?.(taskIds[0]);
      } catch {
        throw new WalletVideoRecoveryPendingError();
      }
    }
    const initialOutput = () => [
      ...directOutput,
      ...taskIds.flatMap(id => taskOutputById.get(id) || []),
    ];
    if (initialOutput().length >= requestCount) return initialOutput().slice(0, requestCount);
    if (taskIds.length === 0) {
      const noTaskOutput = initialOutput();
      if (noTaskOutput.length > 0) return noTaskOutput.slice(0, requestCount);
      throw new Error('云端视频渠道没有返回任务 ID 或视频地址');
    }
    const taskFailures: string[] = [];
    let hasPendingTask = false;
    await Promise.all(taskIds.map(async taskId => {
      if (taskOutputById.has(taskId)) return;
      let lastStatus: unknown = initialTaskStatuses.get(taskId) ?? null;
      while (Date.now() < generationDeadline) {
        await delay(Math.min(getCloudVideoPollAfterMs(lastStatus), generationDeadline - Date.now()));
        if (Date.now() >= generationDeadline) break;
        let statusResponse: unknown;
        try {
          statusResponse = await invoke<unknown>('get_cloud_video_status', {
            taskId,
            clientRequestId,
          });
        } catch (error) {
          // A transient GET failure does not change the upstream task identity.
          // Keep polling the same task after its requested backoff; only clear
          // authentication/validation failures escape as terminal errors.
          if (!isRetryableServerError(error)) {
            // A failed status read cannot prove the already-submitted task failed.
            hasPendingTask = true;
            return;
          }
          lastStatus = error;
          continue;
        }
        // Some upstream video APIs return a task list instead of one task.
        // Never let a historical task's terminal state or media URLs decide
        // the outcome of the task that this request actually started.
        const delivered = getCloudWalletVideoDeliveredResults(statusResponse, taskId);
        if (delivered.length > 0) {
          lastStatus = statusResponse;
          taskOutputById.set(taskId, delivered);
          break;
        }
        lastStatus = selectCloudWalletVideoTaskPayload(statusResponse, taskId);
        const statusState = getNewApiVideoTaskState(lastStatus);
        if (isNewApiVideoFailureState(statusState)) {
          taskFailures.push(getNewApiVideoFailureMessage(lastStatus) || '云端视频任务失败：' + taskId);
          return;
        }
        if (!isNewApiVideoResultReady(lastStatus)) continue;
        const ready = collectVideoStrings(lastStatus)
          .map(cleanExtractedMediaUrl)
          .filter(isCloudWalletVideoResultSource);
        if (ready.length > 0) {
          taskOutputById.set(taskId, Array.from(new Set(ready)));
          break;
        }
      }
      const failure = getNewApiVideoFailureMessage(lastStatus);
      if (failure && !taskFailures.includes(failure)) taskFailures.push(failure);
      if (Date.now() >= generationDeadline && !taskOutputById.has(taskId)) hasPendingTask = true;
    }));
    const output = initialOutput();
    if (output.length === 0) {
      if (hasPendingTask) throw new WalletVideoRecoveryPendingError();
      throw new Error(taskFailures.join('；') || '云端视频任务没有返回视频地址');
    }
    // URL presentation de-duplication is intentionally not used for completion
    // accounting: two valid outputs may point at the same CDN URL.
    return output.slice(0, requestCount);
  } catch (error) {
    throw error instanceof Error ? error : new Error(getErrorMessage(error));
  } finally {
    watchedWalletVideoRequests.delete(clientRequestId);
  }
};

export type CanvasAiVideoInputMode = 'REF' | 'FLF';

export type CanvasAiImageOptions = CanvasAiBaseImageOptions & {
  provider: CanvasAiImageProvider;
  signal?: AbortSignal;
  clientRequestId?: string;
  onImageCharge?: (clientRequestId: string, credits: string) => void;
  /** Until this absolute deadline, follow only the original job across uncertain submissions and transient lookup failures. */
  trackImageReceiptUntil?: number;
  canReplayMissingImage?: () => boolean;
};

export type CanvasAiVideoOptions = CanvasAiImageOptions & {
  timeoutSecs?: number;
  onLegacyTaskId?: (taskId: string) => Promise<void>;
  duration?: number;
  inputMode?: CanvasAiVideoInputMode;
  inputVideos?: string[];
  inputAudios?: string[];
};

const getErrorMessage = (error: unknown) => {
  if (!error) return 'Unknown error';
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  try {
    const value = error as {
      message?: string;
      msg?: string;
      detail?: string;
      error?: string | { message?: string; detail?: string; code?: string | number };
      error_description?: string;
    };
    if (typeof value.error === 'string') return value.error;
    return value.message
      || value.msg
      || value.error?.message
      || value.error?.detail
      || value.error_description
      || value.detail
      || JSON.stringify(error);
  } catch (_) {
    return String(error);
  }
};
const isRetryableServerError = (error: unknown) => /HTTP\s*5\d\d|internal server error|bad gateway|service unavailable|gateway timeout|connection|error sending request|timed?\s*out|timeout|network|dns|reset|closed|连接|超时|断开/i.test(getErrorMessage(error));

export const isNewApiImageProtocolUnsupportedError = (error: unknown) => {
  const message = getErrorMessage(error);
  return /(?:HTTP|status(?:\s+code)?)[^\d]{0,8}(?:404|405|501)\b/i.test(message)
    || /(?:method not allowed|no route matched|cannot\s+post|unsupported endpoint|endpoint not (?:found|supported)|route not found|not implemented)/i.test(message)
    || /(?:路由|接口|端点).{0,24}(?:不存在|未找到|不支持|未实现)|(?:不存在|未找到|不支持|未实现).{0,24}(?:路由|接口|端点)/i.test(message);
};

const getNewApiImageHttpStatus = (error: unknown) => {
  const match = getErrorMessage(error).match(/(?:HTTP|status(?:\s+code)?)[^\d]{0,8}(\d{3})\b/i);
  return match ? Number(match[1]) : null;
};

const newApiImageProtocolLabel = (protocol: NewApiImageProtocol) => {
  if (protocol === 'chat_completions') return 'chat/completions';
  if (protocol === 'images_edits') return 'images/edits';
  if (protocol === 'images_generations') return 'images/generations';
  return 'async task';
};

export const formatNewApiImageProtocolError = (
  protocol: NewApiImageProtocol,
  error: unknown,
) => {
  const message = getErrorMessage(error);
  const status = getNewApiImageHttpStatus(error);
  const label = newApiImageProtocolLabel(protocol);
  if (status && [500, 502, 503, 504].includes(status)) {
    return `上游渠道暂时不可用（${label}，HTTP ${status}），请稍后手动重试。`;
  }
  if (isNewApiImageProtocolUnsupportedError(error)) {
    return `当前模型的 ${label} 协议可能配置错误，请切换正确协议后手动重试。`;
  }
  if (/timed?\s*out|timeout|超时/i.test(message)) {
    return `NewAPI ${label} 请求等待超时；上游可能仍在继续生成，请先到中转后台确认后再手动重试。`;
  }
  return `NewAPI ${label} 请求失败：${message}`;
};

export const buildCanvasAiIndexedReferencePrompt = (prompt: string, referenceCount: number) => {
  // Generic generation entry points preserve the user's prompt verbatim.
  // Provider-specific reference numbering belongs in the corresponding
  // server adapter (Veo keeps its own explicit ingredient semantics).
  void referenceCount;
  return prompt.trim();
};

export const orderCanvasAiReferenceSources = (
  inputCount: number,
  indexedSources: Iterable<readonly [number, string]>,
) => {
  const sourceByIndex = new Map(indexedSources);
  const ordered = Array.from({ length: Math.max(0, inputCount) }, (_, index) => (
    sourceByIndex.get(index)?.trim() || ''
  )).filter(Boolean);
  return ordered;
};

const normalizeOutputFormat = (format?: string | null) => (
  String(format || '').trim().toLowerCase() === 'png' ? 'png' : 'jpg'
);

export const normalizeNewApiBaseEndpoint = (endpoint: string) => {
  let trimmed = String(endpoint || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  trimmed = trimmed
    .replace(/\/v1\/(?:models|images\/generations|images\/edits|chat\/completions|video\/generations|videos)(?:\/[^/]+)?$/i, '/v1')
    .replace(/\/(?:models|images\/generations|images\/edits|chat\/completions|video\/generations|videos)(?:\/[^/]+)?$/i, '')
    .replace(/\/+$/, '');
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
};

const imageSizeFromAspectRatio = (aspectRatio?: string) => {
  switch (aspectRatio) {
    case '9:16': return '1024x1792';
    case '16:9': return '1792x1024';
    case '3:4': return '1024x1536';
    case '4:3': return '1536x1024';
    default: return '1024x1024';
  }
};

const normalizeImageAspectRatio = (aspectRatio?: string | null) => {
  const value = String(aspectRatio || '').trim();
  return ['1:1', '3:4', '4:3', '9:16', '16:9'].includes(value) ? value : '1:1';
};

const CLOUD_WALLET_IMAGE_ASPECT_RATIOS = ['1:1', '3:4', '4:3', '9:16', '16:9'] as const;

export const normalizeCloudWalletImageAspectRatio = (aspectRatio?: string | null) => {
  const value = String(aspectRatio || '').trim();
  if ((CLOUD_WALLET_IMAGE_ASPECT_RATIOS as readonly string[]).includes(value)) return value;

  const match = value.match(/^(\d+(?:\.\d+)?)\s*(?::|x|×)\s*(\d+(?:\.\d+)?)$/i);
  if (!match) return '1:1';
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return '1:1';

  const requestedRatio = width / height;
  return CLOUD_WALLET_IMAGE_ASPECT_RATIOS.reduce((best, candidate) => {
    const [bestWidth, bestHeight] = best.split(':').map(Number);
    const [candidateWidth, candidateHeight] = candidate.split(':').map(Number);
    const bestDifference = Math.abs(Math.log(requestedRatio / (bestWidth / bestHeight)));
    const candidateDifference = Math.abs(Math.log(requestedRatio / (candidateWidth / candidateHeight)));
    return candidateDifference < bestDifference ? candidate : best;
  }, CLOUD_WALLET_IMAGE_ASPECT_RATIOS[0]);
};

/**
 * Resolve the wallet payload ratio without silently turning a valid user
 * selection into the first (usually 1:1) capability entry. Capability data
 * can be briefly stale while the wallet catalog refreshes; preserving the
 * normalized standard ratio lets the server validate the original intent.
 */
export const resolveCloudWalletImageAspectRatio = (
  aspectRatio: string | null | undefined,
  capabilities?: Pick<ResolvedImageModelCapabilities, 'source' | 'aspectRatios' | 'aspectRatiosByResolution'> | null,
  resolution?: string | null,
) => {
  const normalizedRequested = normalizeCloudWalletImageAspectRatio(aspectRatio);
  if (capabilities?.source !== 'server') return normalizedRequested;
  const allowed = getImageAspectRatioOptionsForResolution(capabilities, resolution);
  if (allowed.length === 0) return normalizedRequested;
  const exact = allowed.find(value => value.toLowerCase() === String(aspectRatio || '').trim().toLowerCase());
  if (exact) return exact;
  const normalizedAllowed = allowed.map(value => normalizeCloudWalletImageAspectRatio(value));
  if (normalizedAllowed.includes(normalizedRequested)) {
    return allowed[normalizedAllowed.indexOf(normalizedRequested)] || normalizedRequested;
  }
  // Do not downgrade a standard ratio to `allowed[0]` when the catalog is
  // incomplete. A server-side validation error is safer than a wrong shape.
  return normalizedRequested;
};

export const gptImage2SizeFromAspectRatio = (aspectRatio?: string, resolution?: string) => {
  const normalizedResolution = normalizeCanvasAiImageResolution(resolution);
  if (normalizedResolution === '8k') throw new Error('此旧版 Images API 尺寸映射未配置 8K，请使用已开通 8K 的云端模型');
  const requestedSize = String(aspectRatio || '').trim().replace(/×/g, 'x');
  const xaisSizeModel = normalizedResolution === '4k' ? 'Xais Img2_4K' : 'Xais Img2_2K';
  if (normalizedResolution !== '1k' && getXaisImage2RatioOptions(xaisSizeModel).includes(requestedSize)) {
    return requestedSize;
  }
  const sizes: Record<Exclude<CanvasAiImageResolution, '8k'>, Record<string, string>> = {
    '1k': {
      '9:16': '720x1280',
      '16:9': '1280x720',
      '3:4': '768x1024',
      '4:3': '1024x768',
      '1:1': '1024x1024',
    },
    '2k': {
      '9:16': '1152x2048',
      '16:9': '2048x1152',
      '3:4': '1536x2048',
      '4:3': '2048x1536',
      '1:1': '2048x2048',
    },
    '4k': {
      '9:16': '2160x3840',
      '16:9': '3840x2160',
      '3:4': '2400x3200',
      '4:3': '3200x2400',
      '1:1': '2880x2880',
    },
  };
  return sizes[normalizedResolution][normalizeImageAspectRatio(aspectRatio)];
};

const newApiSizeFromAspectRatio = (model?: string | null, aspectRatio?: string, resolution?: string) => (
  isGptImage2LikeModel(model)
    ? gptImage2SizeFromAspectRatio(aspectRatio, resolution)
    : supportsNewApiImageFamilyResolution(model)
    ? gptImage2SizeFromAspectRatio(normalizeImageAspectRatio(aspectRatio), resolution)
    : imageSizeFromAspectRatio(normalizeImageAspectRatio(aspectRatio))
);

export const newApiImageRequestParams = (
  model: string,
  count: number,
  aspectRatio?: string,
  resolution?: string,
  outputFormat?: string,
) => {
  const ratio = normalizeImageAspectRatio(aspectRatio);
  const normalizedResolution = normalizeCanvasAiImageResolution(resolution);
  const requestedDimension = String(aspectRatio || '').trim().replace(/×/g, 'x');
  const usesExactGptImage2Size = isGptImage2LikeModel(model)
    && /^\d+x\d+$/i.test(requestedDimension)
    && normalizedResolution !== '1k';
  const family = getNewApiImageModelFamily(model);
  if (family === 'nano-banana-pro' || family === 'nano-banana-2') {
    const resolutionLabel = normalizedResolution.toUpperCase();
    return {
      n: count,
      aspect_ratio: ratio,
      output_resolution: resolutionLabel,
      image_size: resolutionLabel,
    };
  }
  const size = newApiSizeFromAspectRatio(model, aspectRatio, normalizedResolution);
  const isGptImage2 = isGptImage2LikeModel(model);
  const normalizedOutputFormat = normalizeOutputFormat(outputFormat);
  return {
    n: count,
    size,
    ...(!usesExactGptImage2Size ? { aspect_ratio: ratio } : {}),
    ...(isGptImage2 ? {
      quality: 'medium',
      ...(normalizedOutputFormat === 'png'
        ? { output_format: 'png', background: 'transparent' }
        : {}),
    } : {}),
  };
};

const normalizeNewApiVideoResolution = (resolution?: string | null) => {
  const value = String(resolution || '').trim().toLowerCase();
  return value === '480p' || value === '1080p' ? value : '720p';
};

export const isSora2VideoModel = (model?: string | null) => (
  String(model || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-') === 'sora-2'
);

export const isVeo31VideoModel = (model?: string | null) => {
  const normalized = String(model || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return normalized === 'veo-3-1' || normalized === 'veo-3-1-fast';
};

export const getNewApiVideoResolutionValues = (model?: string | null): string[] => (
  isSeedance20VideoModel(model)
    ? getMikotoVideoResolutionValues(model)
    : isSora2VideoModel(model) ? ['720p'] : ['720p', '1080p']
);

export const normalizeNewApiVideoResolutionForModel = (
  model?: string | null,
  resolution?: string | null,
) => {
  const normalized = normalizeNewApiVideoResolution(resolution);
  const values = getNewApiVideoResolutionValues(model);
  return values.includes(normalized) ? normalized : values[0] || '720p';
};

export const getNewApiVideoDurationValues = (model?: string | null): number[] => (
  isSeedance20VideoModel(model)
    ? Array.from({ length: 12 }, (_, index) => index + 4)
    : isSora2VideoModel(model) ? [8, 12] : [4, 5, 6, 7, 8]
);

export const normalizeNewApiVideoDurationForModel = (
  model?: string | null,
  duration?: number | string | null,
) => {
  const values = getNewApiVideoDurationValues(model);
  const requested = Number(duration);
  if (values.includes(requested)) return requested;
  const fallback = values[0] ?? 8;
  if (!Number.isFinite(requested)) return fallback;
  return values.reduce((best, value) => (
    Math.abs(value - requested) < Math.abs(best - requested) ? value : best
  ), fallback);
};

export const normalizeNewApiVideoAspectRatio = (aspectRatio?: string | null) => (
  String(aspectRatio || '').trim() === '9:16' ? '9:16' : '16:9'
);

export const normalizeSeedanceVideoAspectRatio = (aspectRatio?: string | null) => {
  const value = String(aspectRatio || '').trim();
  return ['16:9', '9:16', '1:1', '4:3', '3:4'].includes(value) ? value : '16:9';
};

export const getNewApiVideoReferenceLimit = (model?: string | null) => (
  isSora2VideoModel(model) ? 1 : 3
);

export const getCanvasAiVideoReferenceSlots = (
  model?: string | null,
  inputMode?: CanvasAiVideoInputMode | string | null,
  provider?: CanvasAiImageProvider | string | null,
  resolvedCapabilities?: ResolvedVideoModelCapabilities | null,
) => {
  const supportsFirstLastFrame = resolvedCapabilities?.firstLastFrame ?? !isSora2VideoModel(model);
  const mode: CanvasAiVideoInputMode = inputMode === 'FLF' && supportsFirstLastFrame ? 'FLF' : 'REF';
  if (mode === 'FLF') return { mode, imageSlots: 2, videoSlots: 0, audioSlots: 0 };
  if (resolvedCapabilities) return {
    mode,
    imageSlots: resolvedCapabilities.referenceImages,
    videoSlots: resolvedCapabilities.referenceVideos,
    audioSlots: resolvedCapabilities.referenceAudios,
  };
  if (isSeedanceLikeVideoModel(model)) return { mode, ...SEEDANCE_2_REFERENCE_SLOTS };
  if (provider === 'mikoto' && /^kling-video$/i.test(String(model || '').trim())) {
    return { mode, imageSlots: 2, videoSlots: 0, audioSlots: 0 };
  }
  if (provider === 'mikoto' && /^kling-omni-video$/i.test(String(model || '').trim())) {
    return { mode, imageSlots: 3, videoSlots: 0, audioSlots: 0 };
  }
  if (getCanvasAiVideoProviderForModel(model) === 'new-api') {
    return { mode, imageSlots: getNewApiVideoReferenceLimit(model), videoSlots: 0, audioSlots: 0 };
  }
  return { mode, imageSlots: 9, videoSlots: 1, audioSlots: 0 };
};

export const getCanvasAiVideoReferenceSlotLabels = (
  model?: string | null,
  inputMode?: CanvasAiVideoInputMode | string | null,
  provider?: CanvasAiImageProvider | string | null,
  resolvedCapabilities?: ResolvedVideoModelCapabilities | null,
) => {
  const slots = getCanvasAiVideoReferenceSlots(model, inputMode, provider, resolvedCapabilities);
  if (slots.mode === 'FLF') return ['首帧', '尾帧'];
  if (resolvedCapabilities?.source === 'server') {
    return Array.from({ length: slots.imageSlots }, (_, index) => `参考图${index + 1}`);
  }
  if (provider === 'mikoto' && /^kling-video$/i.test(String(model || '').trim())) return ['首帧', '尾帧'];
  if (provider === 'mikoto' && /^kling-omni-video$/i.test(String(model || '').trim())) {
    return Array.from({ length: slots.imageSlots }, (_, index) => `主体${index + 1}`);
  }
  if (isSeedanceLikeVideoModel(model)) {
    return Array.from({ length: slots.imageSlots }, (_, index) => `参考图${index + 1}`);
  }
  if (isVeo31VideoModel(model)) {
    return ['主体', '场景/背景', '风格/纹理'].slice(0, slots.imageSlots);
  }
  return Array.from({ length: slots.imageSlots }, (_, index) => `参考图${index + 1}`);
};

export const getCanvasAiVideoReferenceSlotDisplayLabel = (
  inputIndex: number,
  slots: { mode: CanvasAiVideoInputMode; imageSlots: number; videoSlots: number; audioSlots: number },
  imageLabels: readonly string[],
  resolvedCapabilities?: ResolvedVideoModelCapabilities | null,
) => {
  if (slots.mode === 'FLF') return inputIndex === 0 ? '首帧' : '尾帧';
  const videoIndex = inputIndex - slots.imageSlots;
  const audioIndex = videoIndex - slots.videoSlots;
  const isVideo = videoIndex >= 0 && videoIndex < slots.videoSlots;
  const isAudio = audioIndex >= 0 && audioIndex < slots.audioSlots;
  const baseLabel = isAudio
    ? `参考音频${audioIndex + 1}`
    : isVideo
      ? `参考视频${videoIndex + 1}`
      : imageLabels[inputIndex] || `参考图${inputIndex + 1}`;
  const isRequired = resolvedCapabilities?.source === 'server' && (
    isAudio
      ? audioIndex < resolvedCapabilities.minReferenceAudios
      : isVideo
        ? videoIndex < resolvedCapabilities.minReferenceVideos
        : inputIndex < resolvedCapabilities.minReferenceImages
  );
  return isRequired ? `${baseLabel} · 必需` : baseLabel;
};

export const validateCanvasAiVideoReferences = (
  model: string | null | undefined,
  inputMode: CanvasAiVideoInputMode | string | null | undefined,
  imageCount: number,
  resolvedCapabilities?: ResolvedVideoModelCapabilities | null,
  videoCount = 0,
  audioCount = 0,
) => {
  const supportsFirstLastFrame = resolvedCapabilities?.supportsFirstLastFrame
    ?? resolvedCapabilities?.firstLastFrame
    ?? !isSora2VideoModel(model);
  if (resolvedCapabilities?.source === 'server' && inputMode === 'FLF' && !resolvedCapabilities.firstLastFrame) {
    return '该模型不支持首尾帧模式，请切换到“参考图”模式';
  }
  if (inputMode === 'FLF' && supportsFirstLastFrame && imageCount !== 2) {
    return '首尾帧模式需要同时连接首帧和尾帧两张图片；如果只使用一张图片，请切换到“参考图”模式';
  }
  if (resolvedCapabilities?.source === 'server' && inputMode !== 'FLF') {
    if (imageCount < resolvedCapabilities.minReferenceImages) {
      return `该模型至少需要 ${resolvedCapabilities.minReferenceImages} 张参考图`;
    }
    if (imageCount > resolvedCapabilities.referenceImages) {
      return `该模型最多支持 ${resolvedCapabilities.referenceImages} 张参考图`;
    }
    if (videoCount < resolvedCapabilities.minReferenceVideos) {
      return `该模型至少需要 ${resolvedCapabilities.minReferenceVideos} 个参考视频`;
    }
    if (videoCount > resolvedCapabilities.referenceVideos) {
      return `该模型最多支持 ${resolvedCapabilities.referenceVideos} 个参考视频`;
    }
    if (audioCount < resolvedCapabilities.minReferenceAudios) {
      return `该模型至少需要 ${resolvedCapabilities.minReferenceAudios} 个参考音频`;
    }
    if (audioCount > resolvedCapabilities.referenceAudios) {
      return `该模型最多支持 ${resolvedCapabilities.referenceAudios} 个参考音频`;
    }
  }
  return '';
};

export const buildNewApiVideoPrompt = (
  model: string,
  prompt: string,
  inputMode: CanvasAiVideoInputMode | string | null | undefined,
  imageCount: number,
) => {
  const basePrompt = prompt.trim();
  if (!isVeo31VideoModel(model) || inputMode === 'FLF' || imageCount <= 0) return basePrompt;
  const guidance = [
    '参考图1为主体参考：保持主体（人物、角色或产品等）的外观、结构、颜色和关键识别特征一致。',
    '参考图2为场景/背景参考：保持环境、空间关系、构图和光线氛围。',
    '参考图3为风格/纹理参考：保持材质、色彩、质感和整体视觉风格。',
  ].slice(0, Math.min(3, imageCount));
  return `${basePrompt}\n\n参考图用途（请按编号分别使用，不要混淆）：\n${guidance.join('\n')}`;
};

export const getNewApiVideoDimensions = (aspectRatio?: string, resolution?: string) => {
  const ratio = normalizeImageAspectRatio(aspectRatio);
  const shortEdge = normalizeNewApiVideoResolution(resolution) === '1080p'
    ? 1080
    : normalizeNewApiVideoResolution(resolution) === '480p' ? 480 : 720;
  switch (ratio) {
    case '16:9': return { width: shortEdge === 480 ? 854 : Math.round(shortEdge * 16 / 9), height: shortEdge };
    case '9:16': return { width: shortEdge, height: shortEdge === 480 ? 854 : Math.round(shortEdge * 16 / 9) };
    case '4:3': return { width: Math.round(shortEdge * 4 / 3), height: shortEdge };
    case '3:4': return { width: shortEdge, height: Math.round(shortEdge * 4 / 3) };
    default: return { width: shortEdge, height: shortEdge };
  }
};

export const newApiVideoRequestParams = (options: {
  model: string;
  prompt: string;
  inputImages?: string[];
  inputVideos?: string[];
  inputAudios?: string[];
  aspectRatio?: string;
  resolution?: string;
  duration?: number;
  inputMode?: CanvasAiVideoInputMode;
  count?: number;
  capabilities?: ResolvedVideoModelCapabilities;
}) => {
  const model = options.model.trim();
  const isSeedance = isSeedance20VideoModel(model);
  const isFirstLastFrame = options.inputMode === 'FLF'
    && (options.capabilities?.firstLastFrame ?? true);
  const capabilities = options.capabilities;
  const inputImages = (options.inputImages || [])
    .filter(Boolean)
    .slice(0, isFirstLastFrame
      ? 2
      : capabilities?.referenceImages ?? (isSeedance ? SEEDANCE_2_REFERENCE_SLOTS.imageSlots : getNewApiVideoReferenceLimit(model)));
  const inputVideos = !isFirstLastFrame && (capabilities ? capabilities.referenceVideos > 0 : isSeedance)
    ? (options.inputVideos || []).filter(Boolean).slice(0, capabilities?.referenceVideos ?? SEEDANCE_2_REFERENCE_SLOTS.videoSlots)
    : [];
  const inputAudios = !isFirstLastFrame && (capabilities ? capabilities.referenceAudios > 0 : isSeedance)
    ? (options.inputAudios || []).filter(Boolean).slice(0, capabilities?.referenceAudios ?? SEEDANCE_2_REFERENCE_SLOTS.audioSlots)
    : [];
  const aspectRatio = capabilities?.aspectRatios.length
    ? capabilities.aspectRatios.find(value => value.toLowerCase() === String(options.aspectRatio || '').trim().toLowerCase())
      || capabilities.aspectRatios[0]
    : isSeedance
    ? normalizeSeedanceVideoAspectRatio(options.aspectRatio)
    : normalizeNewApiVideoAspectRatio(options.aspectRatio);
  const resolution = capabilities?.resolutions.length
    ? capabilities.resolutions.find(value => value.toLowerCase() === String(options.resolution || '').trim().toLowerCase())
      || capabilities.resolutions[0]
    : normalizeNewApiVideoResolutionForModel(model, options.resolution);
  const duration = capabilities?.durations.length
    ? capabilities.durations.find(value => value === Number(options.duration)) || capabilities.durations[0]
    : normalizeNewApiVideoDurationForModel(model, options.duration);
  const dimensions = getNewApiVideoDimensions(aspectRatio, resolution);
  return {
    model,
    prompt: buildNewApiVideoPrompt(model, options.prompt, isFirstLastFrame ? 'FLF' : 'REF', inputImages.length),
    duration,
    size: `${dimensions.width}x${dimensions.height}`,
    ...(inputImages.length > 0 ? { images: inputImages } : {}),
    ...(inputVideos.length > 0 ? { videos: inputVideos } : {}),
    ...(inputAudios.length > 0 ? { audios: inputAudios } : {}),
    ...(isSeedance && (inputImages.length + inputVideos.length + inputAudios.length) > 0
      ? { ref: [...inputImages, ...inputVideos, ...inputAudios] }
      : {}),
  };
};

const XAIS_NANO_RATIO_OPTIONS = ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '21:9', '3:4', '1:4', '4:1', '1:8', '8:1'];

export const XAIS_IMAGE2_RATIO_OPTIONS_BY_MODEL: Record<string, string[]> = {
  'Xais Nano Pro_2K': XAIS_NANO_RATIO_OPTIONS,
  'Xais Nano Pro_4K': XAIS_NANO_RATIO_OPTIONS,
  'Xais Nano2_2K': XAIS_NANO_RATIO_OPTIONS,
  'Xais Nano2_4K': XAIS_NANO_RATIO_OPTIONS,
  'Xais Nano_Lite_1K': XAIS_NANO_RATIO_OPTIONS,
  'Xais Nano Pro_4K_png': XAIS_NANO_RATIO_OPTIONS,
  'Xais Nano2_4K_png': XAIS_NANO_RATIO_OPTIONS,
  'Xais Img2_2K': [
    '2048x2048',
    '2048x1152',
    '1152x2048',
    '2064x1376',
    '1376x2064',
    '2048x1536',
    '1536x2048',
    '2016x864',
    '864x2016',
    '2080x1664',
    '1664x2080',
    '2048x1024',
    '2064x688',
  ],
  'Xais Img2_4K': [
    '2880x2880',
    '3840x2160',
    '2160x3840',
    '3520x2352',
    '2352x3520',
    '3312x2480',
    '2480x3312',
    '3840x1648',
    '1648x3840',
    '3216x2576',
    '2576x3216',
    '3840x1920',
    '3840x1280',
    '1280x3840',
  ],
  'Xais Img2_2K(高画质)': [
    '2048x2048',
    '2048x1152',
    '1152x2048',
    '2064x1376',
    '1376x2064',
    '2048x1536',
    '1536x2048',
    '2016x864',
    '864x2016',
    '2080x1664',
    '1664x2080',
    '2048x1024',
    '2064x688',
  ],
  'Xais Img2_4K(高画质)': [
    '2880x2880',
    '3840x2160',
    '2160x3840',
    '3520x2352',
    '2352x3520',
    '3312x2480',
    '2480x3312',
    '3840x1648',
    '1648x3840',
    '3216x2576',
    '2576x3216',
    '3840x1920',
    '3840x1280',
    '1280x3840',
  ],
};

const toXaisModelToken = (value?: string | null) => (
  String(value || '').trim().replace(/[^a-z0-9]+/gi, '').toLowerCase()
);

const findXaisImageModelOption = (model?: string | null) => {
  const trimmed = String(model || '').trim();
  if (!trimmed) return null;
  const exactOption = XAIS_CHAT_IMAGE_MODEL_OPTIONS.find(option => (
    option.value === trimmed || option.label === trimmed
  ));
  if (exactOption) return exactOption;
  const token = toXaisModelToken(trimmed);
  return XAIS_CHAT_IMAGE_MODEL_OPTIONS.find(option => (
    toXaisModelToken(option.value) === token
    || toXaisModelToken(option.label) === token
  )) || null;
};

const getXaisImageModelValueByLabelToken = (token: string) => (
  XAIS_CHAT_IMAGE_MODEL_OPTIONS.find(option => toXaisModelToken(option.label) === token)?.value || ''
);

export const normalizeXaisImage2Model = (model?: string | null) => {
  const trimmed = String(model || '').trim();
  if (!trimmed) return trimmed;
  const compact = trimmed.replace(/[\s_-]+/g, '_');
  const token = toXaisModelToken(trimmed);
  const option = findXaisImageModelOption(trimmed);
  if (option) return option.value;
  if (/^c3f$/i.test(trimmed)) return XAIS_CHAT_IMAGE_MODEL_DEFAULT;
  if (/^(?:xais)?nanobananapro4k(?:png|5)$/i.test(token) || /^xaisnanopro4kpng$/i.test(token) || /^nano_banana_pro_4k_5$/i.test(compact)) return 'Xais Nano Pro_4K_png';
  if (/^(?:xais)?nanobanana24k(?:png|5)$/i.test(token) || /^xaisnano24kpng$/i.test(token) || /^nano_banana_2_4k_5$/i.test(compact)) return 'Xais Nano2_4K_png';
  if (/^(?:xais)?nanobananapro2k0?$/i.test(token) || /^xaisnanopro2k$/i.test(token) || /^nano_banana_pro_2k(?:_0)?$/i.test(compact)) return 'Xais Nano Pro_2K';
  if (/^(?:xais)?nanobananapro4k0?$/i.test(token) || /^xaisnanopro4k$/i.test(token) || /^nano_banana_pro_4k(?:_0)?$/i.test(compact)) return 'Xais Nano Pro_4K';
  if (/^(?:xais)?nanobanana22k0?$/i.test(token) || /^xaisnano22k$/i.test(token) || /^nano_banana_2_2k(?:_0)?$/i.test(compact)) return 'Xais Nano2_2K';
  if (/^(?:xais)?nanobanana24k0?$/i.test(token) || /^xaisnano24k$/i.test(token) || /^nano_banana_2_4k(?:_0)?$/i.test(compact)) return 'Xais Nano2_4K';
  if (/^(?:xais)?nanobananalite(?:1k)?0?$/i.test(token) || /^xaisnanolite1k$/i.test(token) || /^nano_banana_lite_1k(?:_0)?$/i.test(compact)) return 'Xais Nano_Lite_1K';
  if (/^(?:xais)?(?:img2|image2)4k(?:h|hq|high|highquality)$/i.test(token) || /^xais_img2_4k_h$/i.test(compact)) {
    return getXaisImageModelValueByLabelToken('img24kh') || trimmed;
  }
  if (/^(?:xais)?(?:img2|image2)2k(?:h|hq|high|highquality)$/i.test(token) || /^xais_img2_2k_h$/i.test(compact)) {
    return getXaisImageModelValueByLabelToken('img22kh') || trimmed;
  }
  if (/^(?:xais)?(?:img2|image2)4k$/i.test(token) || /^xais_img2_4k$/i.test(compact)) return 'Xais Img2_4K';
  if (/^(?:xais)?(?:img2|image2)2k$/i.test(token) || /^xais_img2_2k$/i.test(compact)) return 'Xais Img2_2K';
  return trimmed;
};

export const XAIS_IMAGE_REQUEST_MODEL_BY_UI_MODEL: Record<string, string> = {
  'Xais Nano Pro_2K': 'Nano_Banana_Pro_2K_0',
  'Xais Nano Pro_4K': 'Nano_Banana_Pro_4K_0',
  'Xais Nano2_2K': 'Nano_Banana_2_2K_0',
  'Xais Nano2_4K': 'Nano_Banana_2_4K_0',
  'Xais Nano_Lite_1K': 'Xais_Nano_Lite_1K',
  'Xais Nano Pro_4K_png': 'Nano_Banana_Pro_4K_5',
  'Xais Nano2_4K_png': 'Nano_Banana_2_4K_5',
  'Xais Img2_2K': 'Image2_2K',
  'Xais Img2_4K': 'Image2_4K',
  'Xais Img2_2K(高画质)': 'Xais_Img2_2K_H',
  'Xais Img2_4K(高画质)': 'Xais_Img2_4K_H',
};

export const resolveXaisImageRequestModel = (model?: string | null) => {
  const normalized = normalizeXaisImage2Model(model || XAIS_CHAT_IMAGE_MODEL_DEFAULT);
  return XAIS_IMAGE_REQUEST_MODEL_BY_UI_MODEL[normalized] || normalized || XAIS_CHAT_IMAGE_MODEL_DEFAULT;
};

export const supportsCanvasAiTransparentPng = (
  provider?: string | null,
  model?: string | null,
) => {
  const family = getCanvasAiImageModelFamily(provider, model);
  return family === 'gpt-image-2' || family === 'gpt-image-2-h';
};

export const normalizeCanvasAiOutputFormat = (
  provider?: string | null,
  model?: string | null,
  outputFormat?: string | null,
) => {
  const normalized = normalizeOutputFormat(outputFormat);
  return normalized === 'png' && !supportsCanvasAiTransparentPng(provider, model) ? 'jpg' : normalized;
};

export type CanvasAiImageModelFamily =
  | 'nano-banana-pro'
  | 'nano-banana-2'
  | 'nano-banana-lite'
  | 'gpt-image-2'
  | 'gpt-image-2-h';

const xaisModelTokens = (model?: string | null) => ({
  raw: toXaisModelToken(model),
  request: toXaisModelToken(resolveXaisImageRequestModel(model)),
});

export const getCanvasAiImageModelFamily = (
  provider?: string | null,
  model?: string | null,
): CanvasAiImageModelFamily | null => {
  if (provider === 'new-api' || provider === 'bigmodel' || provider === 'mikoto') {
    const newApiFamily = getNewApiImageModelFamily(model);
    if (newApiFamily) return newApiFamily;
    const token = toImageModelToken(model);
    if (token.includes('nanobananapro')) return 'nano-banana-pro';
    if (token.includes('nanobanana2')) return 'nano-banana-2';
    if (token.includes('nanobananalite')) return 'nano-banana-lite';
  }
  if (isGptImage2LikeModel(model)) return 'gpt-image-2';
  if (provider !== 'xais-chat') return null;

  const { raw, request } = xaisModelTokens(model);
  const combined = `${raw}|${request}`;
  const isImage2High = /(?:img2|image2)(?:2k|4k)(?:h|hq|high|highquality)(?:$|\|)/i.test(combined)
    || /xais(?:img2|image2)(?:2k|4k)h/i.test(combined);
  if (isImage2High) return 'gpt-image-2-h';
  if (/(?:img2|image2)(?:2k|4k)/i.test(combined)) return 'gpt-image-2';
  if (/(?:nanobananapro|bananapro|nanopro)/i.test(combined)) return 'nano-banana-pro';
  if (/(?:nanobanana2|banana2|nano2)/i.test(combined)) return 'nano-banana-2';
  if (/(?:nanobananalite|bananalite|nanolite)/i.test(combined)) return 'nano-banana-lite';
  return null;
};

export const getCanvasAiPublicImageModelPriority = (
  provider?: string | null,
  model?: string | null,
) => {
  const family = getCanvasAiImageModelFamily(provider, model);
  if (family === 'nano-banana-pro') return 0;
  if (family === 'nano-banana-2') return 1;
  if (family === 'nano-banana-lite') return 2;
  if (family === 'gpt-image-2') return 3;
  if (family === 'gpt-image-2-h') return 4;
  return 99;
};

export const shouldUseCanvasAiNativeImageBatchRequest = (
  provider: CanvasAiImageProvider,
  cloudWallet: boolean,
  requestedCount: number,
) => requestedCount <= 1 && (provider === 'new-api' || cloudWallet);

export const getCanvasAiImageOutputConcurrency = (
  _provider: CanvasAiImageProvider,
  _model: string | null | undefined,
  requestedCount: number,
) => {
  // The caller already resolves the requested job count against model capabilities.
  // Jobs are independent count: 1 requests, not the provider's per-request n.
  return Math.max(1, Math.round(Number(requestedCount) || 1));
};

export const getCanvasAiSlotClientRequestId = (
  clientRequestId: string,
  slotIndex: number,
  requestedCount: number,
) => requestedCount > 1
  ? `${clientRequestId}:slot:${slotIndex + 1}`
  : clientRequestId;

const imageFamilyLabel = (family: CanvasAiImageModelFamily) => {
  if (family === 'nano-banana-pro') return 'Nano Banana Pro';
  if (family === 'nano-banana-2') return 'Nano Banana 2';
  if (family === 'nano-banana-lite') return 'Nano Banana Lite 1K';
  if (family === 'gpt-image-2-h') return 'GPT Image 2 H';
  return 'GPT Image 2';
};

export const getCanvasAiPublicImageModelName = (
  provider?: string | null,
  model?: string | null,
) => {
  const family = getCanvasAiImageModelFamily(provider, model);
  return family ? imageFamilyLabel(family) : null;
};

export const getCanvasAiPublicImageModelVariantName = (
  provider?: string | null,
  model?: string | null,
  capabilities?: readonly string[] | null,
  channelName?: string | null,
): string | null => {
  const publicName = getCanvasAiPublicImageModelName(provider, model);
  if (publicName === 'Nano Banana Pro'
    && hasFastNanoBananaCapability('nano-banana-pro', capabilities, channelName)) {
    return 'Nano Banana Pro（稳定高速）';
  }
  if (publicName === 'Nano Banana 2'
    && hasFastNanoBananaCapability('nano-banana-2', capabilities, channelName)) {
    return 'Nano Banana 2（稳定高速）';
  }
  return publicName;
};

export const isHiddenCanvasAiImageModel = (provider?: string | null, model?: string | null) => {
  if (provider !== 'xais-chat') return false;
  if (getCanvasAiImageModelFamily(provider, model) === 'nano-banana-lite') return true;
  const { raw, request } = xaisModelTokens(model);
  return raw.includes('png') || /nanobanana(?:pro|2)4k5$/i.test(request);
};

export const isCanvasAiPublicImageModel = (
  provider?: string | null,
  model?: string | null,
) => Boolean(
  getCanvasAiPublicImageModelName(provider, model)
  && !isLikelyNewApiVideoModel(model)
  && !isHiddenCanvasAiImageModel(provider, model),
);

export const CANVAS_AI_PUBLIC_IMAGE_MODEL_NAMES = [
  'Nano Banana Pro',
  'Nano Banana 2',
  'GPT Image 2',
] as const;

export const CANVAS_AI_IMAGE_MODEL_MENU_NAMES = [
  'Nano Banana Pro',
  'Nano Banana Pro（稳定高速）',
  'Nano Banana 2',
  'Nano Banana 2（稳定高速）',
  'GPT Image 2',
] as const;

export type CanvasAiPublicImageModelName = typeof CANVAS_AI_PUBLIC_IMAGE_MODEL_NAMES[number];

export const getCanvasAiPublicImageModelId = (
  provider: CanvasAiImageProvider,
  publicName: string,
) => {
  const normalizedPublicName = publicName.startsWith('Nano Banana Pro')
    ? 'Nano Banana Pro'
    : publicName.startsWith('Nano Banana 2')
      ? 'Nano Banana 2'
      : publicName;
  if (provider === 'xais-chat') {
    if (normalizedPublicName === 'Nano Banana Pro') return 'Xais Nano Pro_2K';
    if (normalizedPublicName === 'Nano Banana 2') return 'Xais Nano2_2K';
    return 'Xais Img2_2K';
  }
  if (provider === 'bigmodel' && normalizedPublicName === 'Nano Banana Pro') {
    return BIGMODEL_NANO_BANANA_PRO_MODEL;
  }
  if (provider === 'bigmodel' && normalizedPublicName === 'GPT Image 2') {
    return BIGMODEL_GPT_IMAGE_2_MODEL;
  }
  if (normalizedPublicName === 'Nano Banana Pro') return NEW_API_NANO_BANANA_PRO_MODEL;
  if (normalizedPublicName === 'Nano Banana 2') return NEW_API_NANO_BANANA_2_MODEL;
  return NEW_API_GPT_IMAGE_2_MODEL;
};

const xaisImageModelResolution = (model?: string | null): CanvasAiImageResolution | null => {
  const { raw, request } = xaisModelTokens(model);
  const combined = `${raw}|${request}`;
  if (combined.includes('1k')) return '1k';
  if (combined.includes('4k')) return '4k';
  if (combined.includes('2k')) return '2k';
  return null;
};

export const getCanvasAiImageResolutionValues = (
  provider?: string | null,
  model?: string | null,
  capabilities?: readonly string[] | null,
): CanvasAiImageResolution[] => {
  const family = getCanvasAiImageModelFamily(provider, model);
  const normalizedCapabilities = normalizeCanvasAiCapabilities(capabilities);
  if (family === 'gpt-image-2') {
    if (normalizedCapabilities.has('IMAGE_GPT_1K')
      && !normalizedCapabilities.has('IMAGE_GPT')
      && !normalizedCapabilities.has('IMAGE')) return ['1k'];
    if (normalizedCapabilities.has('IMAGE_GPT')
      && !normalizedCapabilities.has('IMAGE_GPT_1K')
      && !normalizedCapabilities.has('IMAGE')) return ['2k', '4k'];
    return ['1k', '2k', '4k'];
  }
  if (family === 'nano-banana-pro') {
    const supportsDual2K = hasNanoBananaDual2KCapability(normalizedCapabilities);
    const supportsFull = hasFullNanoBananaProCapability(normalizedCapabilities);
    if (supportsDual2K && !supportsFull) return ['2k'];
    return ['2k', '4k'];
  }
  if (family === 'nano-banana-2') {
    const supportsDual2K = hasNanoBananaDual2KCapability(normalizedCapabilities);
    const supportsFull = hasFullNanoBanana2Capability(normalizedCapabilities);
    if (supportsDual2K && !supportsFull) return ['2k'];
    return ['2k', '4k'];
  }
  if (family === 'gpt-image-2-h') {
    return ['2k', '4k'];
  }
  return [];
};

export const normalizeCanvasAiImageResolutionForModel = (
  provider?: string | null,
  model?: string | null,
  resolution?: string | null,
  capabilities?: readonly string[] | null,
) => {
  const allowed = getCanvasAiImageResolutionValues(provider, model, capabilities);
  const normalized = normalizeCanvasAiImageResolution(resolution);
  if (allowed.includes(normalized)) return normalized;
  return allowed.includes('2k') ? '2k' : allowed[0] ?? normalized;
};

export const getCanvasAiImageResolutionValuesForCandidates = (
  candidates?: readonly CanvasAiModelCandidate[] | null,
): CanvasAiImageResolution[] => {
  const supported = new Set((candidates || []).flatMap(candidate => (
    (() => {
      if (candidate.modelCapabilities?.resolutions !== undefined) {
        return candidate.modelCapabilities.resolutions.map(value => value.trim().toLowerCase());
      }
      const routeValues = getCanvasAiImageResolutionValues(
        candidate.provider,
        candidate.model,
        candidate.capabilities,
      );
      return routeValues.length > 0
        ? routeValues
        : getCanvasAiImageResolutionValues(
          candidate.provider,
          candidate.canonicalModelId,
          candidate.capabilities,
        );
    })()
  )));
  return (['1k', '2k', '4k', '8k'] as const).filter(resolution => supported.has(resolution));
};

/**
 * Older canvas nodes may persist provider candidates without channel
 * capabilities. Rehydrate those capabilities from the current wallet channel
 * snapshot before resolving a resolution, otherwise a dedicated 1K channel is
 * incorrectly treated as a full 2K/4K channel.
 */
export const hydrateCanvasAiModelCandidateCapabilities = (
  candidates: readonly CanvasAiModelCandidate[],
  channels?: ReadonlyArray<{
    id?: string | null;
    capabilities?: readonly string[] | null;
    modelCapabilities?: Record<string, AiModelCapabilities> | null;
  }> | null,
) => candidates.map(candidate => {
  const channel = channels?.find(item => item.id && item.id === candidate.providerChannelId);
  const modelCapabilities = candidate.modelCapabilities
    || getChannelModelCapabilities(channel, candidate.model, candidate.canonicalModelId);
  const capabilities = candidate.capabilities && candidate.capabilities.length > 0
    ? candidate.capabilities
    : channel?.capabilities && channel.capabilities.length > 0
      ? [...channel.capabilities]
      : undefined;
  return modelCapabilities || capabilities
    ? { ...candidate, capabilities, modelCapabilities }
    : candidate;
});

export const normalizeCanvasAiImageResolutionForCandidates = (
  candidates: readonly CanvasAiModelCandidate[],
  resolution?: string | null,
) => {
  const allowed = getCanvasAiImageResolutionValuesForCandidates(candidates);
  const normalized = normalizeCanvasAiImageResolution(resolution);
  if (allowed.includes(normalized)) return normalized;
  return allowed.includes('2k') ? '2k' : allowed[0] ?? normalized;
};

export const selectCanvasAiImageCandidatesForResolution = (
  candidates: CanvasAiModelCandidate[],
  resolution?: string | null,
) => {
  const normalizedResolution = normalizeCanvasAiImageResolution(resolution);
  const visible = candidates.filter(candidate => {
    if (isHiddenCanvasAiImageModel(candidate.provider, candidate.model)) return false;
    if (candidate.modelCapabilities?.resolutions !== undefined) {
      return candidate.modelCapabilities.resolutions.some(value => value.trim().toLowerCase() === normalizedResolution);
    }
    const family = getCanvasAiImageModelFamily(candidate.provider, candidate.model);
    if (!family) return true;
    return getCanvasAiImageResolutionValues(
      candidate.provider,
      candidate.model,
      candidate.capabilities,
    ).includes(normalizedResolution);
  });
  const routes = new Map<string, CanvasAiModelCandidate[]>();
  for (const candidate of visible) {
    const key = [candidate.source, candidate.provider, candidate.providerChannelId || ''].join('|');
    const route = routes.get(key) || [];
    route.push(candidate);
    routes.set(key, route);
  }

  return Array.from(routes.values()).flatMap(route => {
    const first = route[0];
    if (!first) return [];
    if (first.provider !== 'xais-chat') return [first];
    const exact = route.find(candidate => xaisImageModelResolution(candidate.model) === normalizedResolution);
    return [exact ?? first];
  });
};

/** Structured server data wins; all model-name checks below are legacy fallback. */
export const resolveCanvasAiImageModelCapabilities = (options: {
  provider?: string | null;
  model?: string | null;
  channelCapabilities?: readonly string[] | null;
  canonical?: AiModelCapabilities | null;
  route?: AiModelCapabilities | null;
}) => resolveImageModelCapabilities({
  canonical: options.canonical,
  route: options.route,
  legacy: {
    resolutions: getCanvasAiImageResolutionValues(
      options.provider,
      options.model,
      options.channelCapabilities,
    ),
    maxReferenceImages: options.provider === 'new-api' ? 9 : 8,
    supportsReferenceImages: true,
    supportedOutputFormats: ['jpg', 'png'],
    supportsTransparentBackground: supportsCanvasAiTransparentPng(options.provider, options.model),
    maxOutputs: 4,
  },
});

/** Structured server data wins; Seedance/MiniMax/Veo/Kling remain fallback. */
export const resolveCanvasAiVideoModelCapabilities = (options: {
  provider?: CanvasAiImageProvider | string | null;
  model?: string | null;
  canonical?: AiModelCapabilities | null;
  route?: AiModelCapabilities | null;
}) => {
  const provider = String(options.provider || '').trim();
  const model = String(options.model || '').trim();
  const isMikoto = provider === 'mikoto';
  const isMiniMax = provider === 'minimax' && isMiniMaxH3VideoModel(model);
  const isSeedance = isSeedanceLikeVideoModel(model);
  const isNewApi = provider === 'new-api';
  const resolutions = isMikoto
    ? getMikotoVideoResolutionValues(model)
    : isMiniMax
      ? getMiniMaxH3VideoResolutionValues()
      : isSeedance
        ? getMikotoVideoResolutionValues(model)
        : isNewApi
          ? getNewApiVideoResolutionValues(model)
          : ['480p', '720p', '1080p'];
  const durations = isMikoto || isSeedance
    ? getMikotoVideoDurationValues(model)
    : isNewApi
      ? getNewApiVideoDurationValues(model)
      : Array.from({ length: 12 }, (_, index) => index + 4);
  const slots = getCanvasAiVideoReferenceSlots(model, 'REF', provider);
  const supportsFirstLastFrame = !(isNewApi && isSora2VideoModel(model));
  return resolveVideoModelCapabilities({
    canonical: options.canonical,
    route: options.route,
    legacy: {
      resolutions,
      durations,
      maxReferenceImages: slots.imageSlots,
      maxReferenceVideos: slots.videoSlots,
      maxReferenceAudios: slots.audioSlots,
      supportsReferenceImages: slots.imageSlots > 0,
      supportsReferenceVideo: slots.videoSlots > 0,
      supportsAudioReference: slots.audioSlots > 0,
      supportsFirstLastFrame,
      supportedInputModes: supportsFirstLastFrame
        ? ['reference', 'first_last_frame']
        : ['reference'],
      maxOutputs: 4,
    },
  });
};

export const resolveCanvasAiCandidateInputImages = async (
  inputImages: string[] | undefined,
  candidate: CanvasAiModelCandidate,
  prepareInputImagesForCandidate?: (candidate: CanvasAiModelCandidate) => Promise<string[]>,
) => prepareInputImagesForCandidate
  ? prepareInputImagesForCandidate(candidate)
  : (inputImages || []);

/**
 * Wallet requests must identify the public catalog SKU, while direct/local
 * requests must keep the provider-specific model id. Sending a wallet route's
 * upstream id here can make a node labelled as one SKU resolve to another SKU
 * on the server (for example GPT Image 2.5 falling back to `image2`).
 */
export const getCanvasAiCandidateRequestModel = (
  candidate: CanvasAiModelCandidate,
) => candidate.source === 'wallet' && candidate.canonicalModelId?.trim()
  ? candidate.canonicalModelId.trim()
  : candidate.model;

export const shouldUsePortableWalletImageReferences = (
  cloudWallet: boolean,
  mediaType: 'image' | 'video',
  _provider?: string | null,
) => cloudWallet && (mediaType === 'image' || mediaType === 'video');

export const getCanvasAiReferencePublicationMaxUrlLength = (
  portableWalletReferences: boolean,
  provider?: string | null,
) => portableWalletReferences && provider === 'xais-chat' ? 512 : 64;

export const sortCanvasAiImageCandidatesByChannelPriority = (
  candidates: CanvasAiModelCandidate[],
  orderedChannelIds: string[],
) => {
  const priority = new Map(orderedChannelIds.map((id, index) => [id, index]));
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((left, right) => {
      const leftPriority = left.candidate.providerChannelId
        ? priority.get(left.candidate.providerChannelId) ?? Number.MAX_SAFE_INTEGER
        : Number.MAX_SAFE_INTEGER;
      const rightPriority = right.candidate.providerChannelId
        ? priority.get(right.candidate.providerChannelId) ?? Number.MAX_SAFE_INTEGER
        : Number.MAX_SAFE_INTEGER;
      return leftPriority - rightPriority || left.index - right.index;
    })
    .map(({ candidate }) => candidate);
};

type WalletImageChannelSnapshot = {
  id?: string;
  name?: string;
  provider?: string;
  models?: string[];
  capabilities?: string[];
  error?: string | null;
};

const normalizeWalletChannelProvider = (provider?: string | null): CanvasAiModelCandidate['provider'] => {
  const normalized = String(provider || '').trim().toUpperCase();
  if (normalized === 'XAIS' || normalized === 'XAIS-CHAT') return 'xais-chat';
  if (normalized === 'NEW_API' || normalized === 'NEW-API') return 'new-api';
  if (normalized === 'MIKOTO') return 'mikoto';
  if (normalized === 'BIGMODEL' || normalized === 'BIG_MODEL') return 'bigmodel';
  if (normalized === 'OPENAI-COMPATIBLE') return 'openai-compatible';
  return 'custom';
};

export const reconcileWalletImageCandidates = (
  candidates: CanvasAiModelCandidate[],
  channels: WalletImageChannelSnapshot[],
) => {
  const walletCandidates = candidates.filter(candidate => candidate.source === 'wallet');
  const nonWalletCandidates = candidates.filter(candidate => candidate.source !== 'wallet');
  const requestedPublicNames = new Set(walletCandidates
    .map(candidate => getCanvasAiPublicImageModelVariantName(
      candidate.provider,
      candidate.model,
      candidate.capabilities,
      candidate.providerChannelName,
    ))
    .filter(Boolean));
  if (walletCandidates.length === 0 || requestedPublicNames.size === 0) return candidates;

  const refreshedWalletCandidates: CanvasAiModelCandidate[] = [];
  channels.forEach(channel => {
    const channelId = String(channel.id || '').trim();
    if (!channelId || channel.error) return;
    const provider = normalizeWalletChannelProvider(channel.provider);
    (channel.models || []).forEach(rawModel => {
      const model = String(rawModel || '').trim();
      if (!model || isHiddenCanvasAiImageModel(provider, model)) return;
      const publicName = getCanvasAiPublicImageModelVariantName(
        provider,
        model,
        channel.capabilities,
        channel.name,
      );
      if (!publicName || !requestedPublicNames.has(publicName)) return;
      refreshedWalletCandidates.push({
        source: 'wallet',
        provider,
        model,
        providerChannelId: channelId,
        providerChannelName: channel.name,
        capabilities: channel.capabilities,
      });
    });
  });
  return refreshedWalletCandidates.length > 0
    ? [...refreshedWalletCandidates, ...nonWalletCandidates]
    : candidates;
};

/** Rate limits are user-visible; do not amplify them with more paid submissions. */
export const isCanvasAiImageRateLimitError = (error: unknown) => {
  const message = getErrorMessage(error).trim();
  const statusMatch = message.match(/(?:status[_ ]?code\s*[=:]\s*|HTTP\s+|\()(\d{3})(?:\)|\b)/i);
  if (statusMatch && Number(statusMatch[1]) === 429) return true;
  return /rate[_\s-]*limit(?:ed| exceeded)?|too many (?:requests|concurrent)|concurrenc(?:y|ies)[^\n]{0,80}(?:limit|exceed|full)/i.test(message);
};

export const shouldTryNextCanvasAiImageCandidate = (error: unknown) => {
  if (isCanvasAiImageRateLimitError(error)) return false;
  const message = getErrorMessage(error).trim();
  const statusMatch = message.match(/(?:status[_ ]?code\s*[=:]\s*|HTTP\s+|\()(\d{3})(?:\)|\b)/i);
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  if ([400, 401, 402, 403, 404, 408, 422, 500, 502, 503, 504, 529].includes(status)) return true;
  return /(?:provider_model_family_mismatch|insufficient[_\s-]*(?:credits?|balance)|quota[_\s-]*(?:exceeded|insufficient)|provider_(?:unavailable|auth_failed)|invalid[_\s-]*api[_\s-]*key|authentication failed|unauthorized|forbidden|model[^\n]{0,80}(?:not found|unsupported|unavailable)|(?:not found|unsupported)[^\n]{0,80}model|(?:provided|reference|input) image is not valid|invalid (?:provided|reference|input) image|(?:compute|server|system|service|resource)[_\s-]*(?:busy|overloaded|exhausted|unavailable)|(?:capacity|resources?)[^\n]{0,80}(?:full|busy|exhausted|unavailable|insufficient)|temporarily unavailable|no available (?:worker|resource|capacity)|operation copy failed|copy operation failed|source path does not exist|no such file|file (?:does not exist|not found)|余额不足|额度不足|渠道不可用|渠道鉴权失败|算力(?:紧张|不足|已满)|(?:系统|服务|服务器|资源|渠道)(?:繁忙|拥堵|过载)|暂无可用算力|资源不足|排队已满|源文件不存在|文件(?:复制失败|不存在|未找到))/i.test(message);
};

export const shouldRetrySameCanvasAiImageCandidate = (error: unknown) => {
  if (isCanvasAiImageRateLimitError(error)) return false;
  const message = getErrorMessage(error).trim();
  if (/AMBIGUOUS_SUBMIT|IMAGE_TASK_RECOVERY_REQUIRED|IMAGE_RESULT_PERSISTENCE_FAILED|duplicate_request|结果待确认/i.test(message)) return false;
  const statusMatch = message.match(/(?:status[_ ]?code\s*[=:]\s*|HTTP\s+|\()(\d{3})(?:\)|\b)/i);
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  if ([503, 529].includes(status)) return true;
  return /(?:rate[_\s-]*limit(?:ed| exceeded)?|too many (?:requests|concurrent)|concurrenc(?:y|ies)[^\n]{0,80}(?:limit|exceed|full)|(?:compute|server|system|service|resource)[_\s-]*(?:busy|overloaded|exhausted|unavailable)|(?:capacity|resources?)[^\n]{0,80}(?:full|busy|exhausted|unavailable|insufficient)|temporarily unavailable|no available (?:worker|resource|capacity)|请求过于频繁|并发(?:数|量|请求)?[^\n]{0,40}(?:上限|超限|超过|已满|限制)|算力(?:紧张|不足|已满)|(?:系统|服务|服务器|资源|渠道)(?:繁忙|拥堵|过载)|暂无可用算力|资源不足|排队已满)/i.test(message);
};

export const getXaisImageModelDisplayName = (model?: string | null) => {
  const family = getCanvasAiImageModelFamily('xais-chat', model);
  if (family) return imageFamilyLabel(family);
  const normalized = normalizeXaisImage2Model(model || XAIS_CHAT_IMAGE_MODEL_DEFAULT);
  const optionLabel = XAIS_CHAT_IMAGE_MODEL_OPTIONS.find(option => option.value === normalized)?.label;
  if (optionLabel) return optionLabel;
  return resolveXaisImageRequestModel(normalized)
    .replace(/_/g, ' ')
    .replace(/\s+0$/g, '')
    .trim();
};

export const isXaisImage2Model = (model?: string | null) => (
  !!XAIS_IMAGE2_RATIO_OPTIONS_BY_MODEL[normalizeXaisImage2Model(model)]
);

export const getXaisImage2RatioOptions = (model?: string | null) => (
  XAIS_IMAGE2_RATIO_OPTIONS_BY_MODEL[normalizeXaisImage2Model(model)] || []
);

const parseRatioParts = (value?: string | null) => {
  const match = String(value || '').trim().match(/^(\d+(?:\.\d+)?)\s*(?::|x|×)\s*(\d+(?:\.\d+)?)$/i);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
};

const gcd = (a: number, b: number): number => {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x || 1;
};

const parseAspectRatio = (aspectRatio?: string) => {
  const parsed = parseRatioParts(aspectRatio) || { width: 1, height: 1 };
  const widthRatio = parsed.width;
  const heightRatio = parsed.height;
  const divisor = gcd(widthRatio, heightRatio);
  return {
    ratio: `${Math.round(widthRatio / divisor)}:${Math.round(heightRatio / divisor)}`,
    value: widthRatio / heightRatio,
  };
};

export const resolveXaisImage2Ratio = (model?: string | null, aspectRatio?: string | null) => {
  const options = getXaisImage2RatioOptions(model);
  if (options.length === 0) return String(aspectRatio || '1:1');
  const value = String(aspectRatio || '').trim();
  if (options.includes(value)) return value;

  const target = parseAspectRatio(value || '1:1').value;
  return options.reduce((best, option) => {
    const bestDiff = Math.abs(parseAspectRatio(best).value - target);
    const optionDiff = Math.abs(parseAspectRatio(option).value - target);
    return optionDiff < bestDiff ? option : best;
  }, options[0]);
};

const cleanExtractedMediaUrl = (value: string) => (
  String(value || '')
    .trim()
    .replace(/^["'`]+/g, '')
    .replace(/["'`\\]+$/g, '')
    .replace(/[.,;，。；]+$/g, '')
);

export const collectVideoStrings = (value: unknown, output: string[] = []): string[] => {
  if (!value) return output;

  if (typeof value === 'string') {
    const dataUrls = value.match(/data:video\/[a-zA-Z0-9.+-]+;base64,[a-zA-Z0-9+/=]+/g);
    if (dataUrls) output.push(...dataUrls);
    const markdownUrls = Array.from(value.matchAll(/\[[^\]]*\]\(([^)]+)\)/g))
      .map(match => match[1])
      .filter(Boolean);
    output.push(...markdownUrls.map(cleanExtractedMediaUrl).filter(url => /^https?:\/\//i.test(url)));
    const urls = value.match(/https?:\/\/[^\s"'<>)}\]]+/gi);
    if (urls) {
      output.push(...urls.map(cleanExtractedMediaUrl));
    }
    return output;
  }

  if (Array.isArray(value)) {
    value.forEach(item => collectVideoStrings(item, output));
    return output;
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.walletVideoResults) && record.walletVideoResults.length > 0) {
      collectVideoStrings(record.walletVideoResults, output);
      return output;
    }
    for (const [key, nested] of Object.entries(record)) {
      const normalizedKey = key.toLowerCase();
      if (/^(?:error|err|message|msg|detail|upret|trace|stack|raw|debug)$/i.test(normalizedKey)) {
        continue;
      }
      if (typeof nested === 'string') {
        if (
          /^https?:\/\//i.test(nested) &&
          /(url|uri|href|download|output|video|file|result)/i.test(normalizedKey)
        ) {
          output.push(cleanExtractedMediaUrl(nested));
          continue;
        }
        if (
          normalizedKey === 'b64_json' ||
          normalizedKey === 'video_base64' ||
          normalizedKey === 'base64'
        ) {
          output.push(`data:video/mp4;base64,${nested.replace(/^data:video\/[a-zA-Z0-9.+-]+;base64,/, '')}`);
          continue;
        }
      }
      collectVideoStrings(nested, output);
    }
  }

  return output;
};

const isCloudWalletVideoResultSource = (value: string) => {
  const source = cleanExtractedMediaUrl(value);
  if (/^data:video\//i.test(source)) return true;
  try {
    const url = new URL(source);
    return /\/v1\/ai\/video-results\//i.test(url.pathname)
      || /\.(?:avi|m4v|mov|mp4|webm)$/i.test(url.pathname);
  } catch (_) {
    return false;
  }
};

const cloudWalletVideoTaskMatches = (value: Record<string, unknown>, expectedTaskId: string) => {
  for (const [key, nested] of Object.entries(value)) {
    const normalized = normalizeVideoTaskFieldKey(key);
    if (CLOUD_WALLET_VIDEO_TASK_ID_KEYS.has(normalized)
      && (typeof nested === 'string' || typeof nested === 'number')
      && String(nested).trim() === expectedTaskId) {
      return true;
    }
    if ((normalized === 'task_ids' || normalized === 'upstream_task_ids') && Array.isArray(nested)
      && nested.some(item => (typeof item === 'string' || typeof item === 'number') && String(item).trim() === expectedTaskId)) {
      return true;
    }
  }
  return false;
};

const directCloudWalletVideoSources = (value: Record<string, unknown>) => {
  const candidates: unknown[] = [];
  for (const key of ['walletVideoResults', 'video_url', 'videoUrl', 'video', 'videos']) {
    if (value[key] !== undefined) candidates.push(value[key]);
  }
  if (Array.isArray(value.results) && value.results.every(item => typeof item === 'string')) {
    candidates.push(value.results);
  }
  return Array.from(new Set(collectVideoStrings(candidates)
    .map(cleanExtractedMediaUrl)
    .filter(isCloudWalletVideoResultSource)));
};

const findCloudWalletVideoDeliveredResults = (
  value: unknown,
  expectedTaskId: string,
  seen = new Set<object>(),
  depth = 0,
): string[] => {
  if (!value || typeof value !== 'object' || depth > 10 || seen.has(value)) return [];
  seen.add(value);
  if (Array.isArray(value)) {
    return Array.from(new Set(value.flatMap(item => (
      findCloudWalletVideoDeliveredResults(item, expectedTaskId, seen, depth + 1)
    ))));
  }
  const record = value as Record<string, unknown>;
  if (cloudWalletVideoTaskMatches(record, expectedTaskId)) {
    const state = getNewApiVideoTaskState(record);
    const terminal = !state || isNewApiVideoSuccessState(state);
    const direct = terminal ? directCloudWalletVideoSources(record) : [];
    if (direct.length > 0) return direct;
    if (Array.isArray(record.results)) {
      const matchingResult = record.results.find(item => (
        item && typeof item === 'object' && cloudWalletVideoTaskMatches(item as Record<string, unknown>, expectedTaskId)
      ));
      if (matchingResult) {
        const nested = findCloudWalletVideoDeliveredResults(matchingResult, expectedTaskId, seen, depth + 1);
        if (nested.length > 0) return nested;
      }
    }
  }
  return Array.from(new Set(Object.values(record).flatMap(nested => (
    findCloudWalletVideoDeliveredResults(nested, expectedTaskId, seen, depth + 1)
  ))));
};

/**
 * Extract only the result belonging to the requested cloud task.  A result
 * URL is accepted only when it is stable wallet storage (or an inline/video
 * file URL), which prevents a task receipt or an upstream status endpoint
 * from becoming a completed canvas output.
 */
export const getCloudWalletVideoDeliveredResults = (value: unknown, taskId: string) => {
  const expectedTaskId = String(taskId || '').trim();
  if (!expectedTaskId) return [];
  return findCloudWalletVideoDeliveredResults(value, expectedTaskId);
};

const getTaskIdFromResponse = (value: unknown): string => {
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = getTaskIdFromResponse(item);
      if (nested) return nested;
    }
    return '';
  }
  if (typeof value === 'string' || typeof value === 'number') {
    return String(value).trim().replace(/^"+|"+$/g, '');
  }
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  const direct = record.task_id || record.taskId || record.id || record.data || record.result;
  if (typeof direct === 'string' || typeof direct === 'number') return String(direct).trim();
  const arrays = [record.data, record.result, record.results, record.task, record.tasks];
  for (const arrayValue of arrays) {
    if (!Array.isArray(arrayValue)) continue;
    for (const item of arrayValue) {
      const nested = getTaskIdFromResponse(item);
      if (nested) return nested;
    }
  }
  const objects = [record.data, record.result, record.task, record.tasks, record.response];
  for (const objectValue of objects) {
    if (!objectValue || typeof objectValue !== 'object' || Array.isArray(objectValue)) continue;
    const nested = getTaskIdFromResponse(objectValue);
    if (nested) return nested;
  }
  return '';
};

const delay = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));

export const debugXaisImage2 = (label: string, value?: unknown) => {
  try {
    if (typeof console === 'undefined') return;
    const at = new Date().toISOString();
    const line = JSON.stringify({ at, label, value }, (_key, nested) => (
      typeof nested === 'string' && nested.length > 4000 ? `${nested.slice(0, 4000)}...` : nested
    ));
    void invoke('append_ai_debug_log', { name: 'xais-image2', line }).catch(() => {});
    if (value === undefined) console.info('[canvas:xais-image2]', label);
    else console.info('[canvas:xais-image2]', label, value);
  } catch (_) {
    // Best-effort diagnostics only.
  }
};

const NEW_API_VIDEO_FAILURE_STATES = new Set([
  'failed',
  'failure',
  'error',
  'cancelled',
  'canceled',
  'rejected',
  'aborted',
  'expired',
  'timeout',
  'timed_out',
]);

const NEW_API_VIDEO_STATE_KEYS = new Set([
  'status',
  'state',
  'task_status',
  'taskstatus',
  'phase',
]);

const NEW_API_VIDEO_NESTED_KEYS = new Set([
  'data',
  'result',
  'results',
  'task',
  'tasks',
  'response',
  'payload',
  'job',
  'operation',
  'meta',
]);

const CLOUD_WALLET_VIDEO_TASK_ID_KEYS = new Set([
  'id',
  'task_id',
  'taskid',
  'video_id',
  'videoid',
]);

const normalizeVideoTaskFieldKey = (value: string) => (
  value.trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[\s-]+/g, '_')
);

const findCloudWalletVideoTaskPayload = (
  value: unknown,
  expectedTaskId: string,
  seen = new Set<object>(),
  depth = 0,
): unknown | undefined => {
  if (!value || typeof value !== 'object' || depth > 10 || seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const matched = findCloudWalletVideoTaskPayload(item, expectedTaskId, seen, depth + 1);
      if (matched !== undefined) return matched;
    }
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const hasExpectedTaskId = Object.entries(record).some(([key, nested]) => (
    CLOUD_WALLET_VIDEO_TASK_ID_KEYS.has(normalizeVideoTaskFieldKey(key))
      && (typeof nested === 'string' || typeof nested === 'number')
      && String(nested).trim() === expectedTaskId
  ));
  if (hasExpectedTaskId) return record;

  for (const nested of Object.values(record)) {
    if (!nested || typeof nested !== 'object') continue;
    const matched = findCloudWalletVideoTaskPayload(nested, expectedTaskId, seen, depth + 1);
    if (matched !== undefined) return matched;
  }
  return undefined;
};

/**
 * Isolate the task requested by the client from provider responses that also
 * contain history. Without this guard, one old failed H3 task can make a new
 * processing task look failed and old result URLs can be cached as new media.
 */
export const selectCloudWalletVideoTaskPayload = (value: unknown, taskId: string): unknown => {
  const expectedTaskId = String(taskId || '').trim();
  if (!expectedTaskId) return value;
  return findCloudWalletVideoTaskPayload(value, expectedTaskId) ?? value;
};

const normalizeNewApiVideoTaskState = (value: unknown) => (
  typeof value === 'string'
    ? value.trim().toLowerCase().replace(/[\s-]+/g, '_')
    : ''
);

const collectNewApiVideoTaskStates = (
  value: unknown,
  states: string[] = [],
  seen = new Set<object>(),
  depth = 0,
): string[] => {
  if (!value || typeof value !== 'object' || depth > 8) return states;
  if (seen.has(value)) return states;
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach(item => collectNewApiVideoTaskStates(item, states, seen, depth + 1));
    return states;
  }
  const record = value as Record<string, unknown>;
  for (const [key, nested] of Object.entries(record)) {
    const normalizedKey = key.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (NEW_API_VIDEO_STATE_KEYS.has(normalizedKey)) {
      const state = normalizeNewApiVideoTaskState(nested);
      if (state) states.push(state);
    }
    if (NEW_API_VIDEO_NESTED_KEYS.has(normalizedKey) || (nested && typeof nested === 'object')) {
      collectNewApiVideoTaskStates(nested, states, seen, depth + 1);
    }
  }
  return states;
};

export const isNewApiVideoFailureState = (state: unknown) => (
  NEW_API_VIDEO_FAILURE_STATES.has(normalizeNewApiVideoTaskState(state))
  || /(?:^|_)(?:failed|failure|error|cancelled|canceled|rejected|aborted|expired|timeout|timed_out)(?:_|$)/.test(
    normalizeNewApiVideoTaskState(state),
  )
);

const NEW_API_VIDEO_SUCCESS_STATES = new Set([
  'complete',
  'completed',
  'done',
  'finished',
  'published',
  'ready',
  'success',
  'succeeded',
]);

export const isNewApiVideoSuccessState = (state: unknown) => (
  NEW_API_VIDEO_SUCCESS_STATES.has(normalizeNewApiVideoTaskState(state))
);

export const getNewApiVideoTaskState = (value: unknown): string => {
  const states = collectNewApiVideoTaskStates(value);
  return states.find(state => isNewApiVideoFailureState(state))
    || states[0]
    || '';
};

const findVideoLifecycleValue = (
  value: unknown,
  keys: ReadonlySet<string>,
  seen = new Set<object>(),
  depth = 0,
): unknown => {
  if (!value || typeof value !== 'object' || depth > 8 || seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findVideoLifecycleValue(item, keys, seen, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const normalizedKey = key.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (keys.has(normalizedKey)) return nested;
    const found = findVideoLifecycleValue(nested, keys, seen, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
};

export const getCloudVideoPollAfterMs = (value: unknown, fallback = 2_500) => {
  if (typeof value === 'string') {
    const retryHint = value.match(/retry[_-]?after(?:[_-]?ms)?\s*[:=]\s*(\d+)/i);
    if (retryHint) {
      const parsedHint = Number(retryHint[1]);
      if (Number.isFinite(parsedHint)) {
        const isMilliseconds = /retry[_-]?after[_-]?ms/i.test(retryHint[0]);
        const milliseconds = isMilliseconds ? parsedHint : parsedHint * 1_000;
        return Math.max(1_000, Math.min(24 * 60 * 60_000, Math.round(milliseconds)));
      }
    }
  }
  const candidate = findVideoLifecycleValue(value, new Set([
    'poll_after_ms', 'pollafterms', 'retry_after_ms', 'retryafterms', 'retry_after', 'retryafter',
  ]));
  const parsed = Number(candidate);
  return Number.isFinite(parsed)
    ? Math.max(1_000, Math.min(24 * 60 * 60_000, Math.round(parsed)))
    : fallback;
};

export const isNewApiVideoResultReady = (value: unknown) => {
  const state = getNewApiVideoTaskState(value);
  const videoAvailable = findVideoLifecycleValue(value, new Set(['video_available', 'videoavailable']));
  if (videoAvailable === false) return false;
  const assetState = normalizeNewApiVideoTaskState(
    findVideoLifecycleValue(value, new Set(['asset_state', 'assetstate'])),
  );
  if (assetState === 'saving' || assetState === 'failed' || assetState === 'expired') return false;
  return !state || isNewApiVideoSuccessState(state);
};

const getNewApiVideoFailureMessage = (
  value: unknown,
  seen = new Set<object>(),
  depth = 0,
): string => {
  if (!value || typeof value !== 'object' || depth > 8) return '';
  if (seen.has(value)) return '';
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const message = getNewApiVideoFailureMessage(item, seen, depth + 1);
      if (message) return message;
    }
    return '';
  }
  const record = value as Record<string, unknown>;
  const state = getNewApiVideoTaskState(record);
  const directFailure = [
    'error',
    'err',
    'fail_reason',
    'failure_reason',
    'failureReason',
    'error_message',
    'errorMessage',
  ];
  for (const key of directFailure) {
    const candidate = record[key];
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const message = getErrorMessage(candidate).trim();
    if (message && !/^unknown error$/i.test(message)) return message;
  }
  if (isNewApiVideoFailureState(state)) {
    for (const key of ['message', 'msg', 'detail']) {
      const candidate = record[key];
      if (typeof candidate !== 'string') continue;
      const message = candidate.trim();
      if (message && !/^(?:pending|processing|queued|running|in_progress)$/i.test(message)) return message;
    }
    return state;
  }
  if (record.success === false || record.ok === false) {
    for (const key of ['message', 'msg', 'detail']) {
      const candidate = record[key];
      if (typeof candidate !== 'string') continue;
      const message = candidate.trim();
      if (message && !/^(?:pending|processing|queued|running|in_progress)$/i.test(message)) return message;
    }
    return 'upstream request failed';
  }
  const numericCode = Number(record.code ?? record.statusCode ?? record.errorCode ?? record.status);
  if (Number.isFinite(numericCode) && numericCode >= 400) {
    for (const key of ['message', 'msg', 'detail']) {
      const candidate = record[key];
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
    return `HTTP ${numericCode}`;
  }
  for (const key of ['message', 'msg', 'detail']) {
    const candidate = record[key];
    if (typeof candidate !== 'string') continue;
    const message = candidate.trim();
    if (/(?:fail(?:ed|ure)?|error|exception|cancelled?|rejected|aborted|expired|timed?[_ -]?out)/i.test(message)) {
      return message;
    }
  }
  for (const [key, nested] of Object.entries(record)) {
    const normalizedKey = key.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (NEW_API_VIDEO_NESTED_KEYS.has(normalizedKey) || (nested && typeof nested === 'object')) {
      const message = getNewApiVideoFailureMessage(nested, seen, depth + 1);
      if (message) return message;
    }
  }
  return '';
};

export const formatNewApiVideoFailureMessage = (message?: string | null) => {
  const raw = String(message || '').trim();
  if (/cloudflare.*(?:403|challenge)|(?:403|429).*cloudflare|list recipes failed/i.test(raw)) {
    return 'NewAPI 上游视频渠道触发 Cloudflare 403/429 限流或挑战，客户端无法绕过。请稍后重试，或在 NewAPI 后台更换/修复视频渠道。';
  }
  return raw;
};

export const generateCanvasAiProviderImages = async (options: CanvasAiImageOptions): Promise<string[]> => {
  if (options.cloudWallet !== true) throw new Error('画布生图需要使用云钱包。');
  if (options.maskImage && options.imageCapabilities?.supportsMask !== true) throw new Error('当前模型/线路能力目录未声明支持 Mask，已阻止发送。');
  return generateCloudWalletImages(options);
};

export const generateCanvasAiProviderVideos = async (options: CanvasAiVideoOptions): Promise<string[]> => {
  if (options.cloudWallet !== true) throw new Error('画布视频生成需要使用云钱包。');
  return generateCloudWalletVideos(options);
};
