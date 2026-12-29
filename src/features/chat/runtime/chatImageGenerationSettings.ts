import { ToolInputIssue } from '../../toolInputIssue';

export const CHAT_AUTO_IMAGE_SETTING = '__auto__';

export class ImageOutputFormatUnavailable extends Error {}
export class ImageRequestConflict extends ToolInputIssue {}

export type ChatImageModelSettingOption = {
  value: string;
  label?: string;
  hint?: string;
  aspectRatios?: string[];
  aspectRatiosByResolution?: Record<string, string[]>;
  resolutions?: string[];
  supportedQualities?: string[];
  supportsMask?: boolean;
  outputFormats?: string[];
};

export type ChatImageGenerationSettings = {
  imageModel?: string;
  imageAspectRatio?: string;
  imageResolution?: string;
  imageQuality?: string;
  imageMaskMode?: 'off' | 'on';
  imageMaskAttachmentId?: string;
  imageModelOptions?: ChatImageModelSettingOption[];
  imageAspectRatioOptions?: string[];
  imageResolutionOptions?: string[];
};

const normalized = (value: unknown) => String(value || '').trim();
const isAuto = (value: unknown) => normalized(value).toLowerCase() === CHAT_AUTO_IMAGE_SETTING;

export function isHistoricalLocalImageChoice(value: unknown): boolean {
  if (typeof value !== 'string' || !value.trimStart().startsWith('[')) return false;
  try {
    const choice: unknown = JSON.parse(value);
    if (!Array.isArray(choice)) return false;
    const candidates: unknown = choice[4];
    return choice[0] === 'local' || (Array.isArray(candidates) && candidates.some(candidate => candidate?.source === 'local'));
  } catch {
    return false;
  }
}

const resolutionRank = (value: string) => {
  const match = value.toLowerCase().match(/(\d+(?:\.\d+)?)k/);
  return match ? Number(match[1]) : 0;
};

const inferAspectRatio = (prompt: string, options: string[]) => {
  const available = options.filter(value => !isAuto(value));
  if (available.length === 0) return undefined;
  const wanted = /(?:竖版|纵向|海报|人像|portrait|vertical|poster|phone|手机)/i.test(prompt)
    ? ['3:4', '9:16', '4:3']
    : /(?:方形|正方形|square|icon|头像|图标)/i.test(prompt)
      ? ['1:1']
      : /(?:横版|宽幅|幻灯片|演示文稿|ppt|powerpoint|排版|拼版|方案板|背景|banner|hero|slide|deck|landscape|wide)/i.test(prompt)
        ? ['16:9', '21:9', '4:3']
        : [];
  return wanted.find(value => available.some(option => option.toLowerCase() === value.toLowerCase()))
    || available.find(value => value.toLowerCase() === '16:9')
    || available[0];
};

const inferResolution = (prompt: string, options: string[]) => {
  const available = options.filter(value => !isAuto(value));
  if (available.length === 0) return undefined;
  const sorted = [...available].sort((a, b) => resolutionRank(a) - resolutionRank(b));
  const highDetail = /(?:排版|文字|海报|幻灯片|方案板|高清|清晰|印刷|超清|细节|presentation|layout|typography|poster|text|detail|high.?res|print)/i.test(prompt);
  if (highDetail) return sorted[sorted.length - 1];
  return sorted.find(value => resolutionRank(value) === 2) || sorted[0];
};

const chooseModel = (prompt: string, options: ChatImageModelSettingOption[], requireMask = false) => {
  const available = options.filter(option => option.value && !isHistoricalLocalImageChoice(option.value) && !isAuto(option.value) && (!requireMask || option.supportsMask === true));
  if (available.length === 0) return undefined;
  const highDetail = /(?:排版|文字|海报|幻灯片|方案板|细节|高清|清晰|印刷|presentation|layout|typography|poster|text|detail|high.?res|print)/i.test(prompt);
  const fast = /(?:草图|快速|草案|预览|draft|sketch|quick|fast|preview)/i.test(prompt);
  const score = (option: ChatImageModelSettingOption) => {
    const haystack = `${option.label || ''} ${option.hint || ''} ${option.value}`.toLowerCase();
    let score = 0;
    if (highDetail && /(?:pro|quality|detail|高清|高质|gpt.?image)/i.test(haystack)) score += 5;
    if (fast && /(?:fast|turbo|lite|mini|快速|高速)/i.test(haystack)) score += 5;
    if (highDetail && /(?:fast|turbo|lite|mini|快速|高速)/i.test(haystack)) score -= 3;
    if (!highDetail && !fast && /(?:pro|quality|detail|gpt.?image)/i.test(haystack)) score += 1;
    return score;
  };
  return [...available].sort((left, right) => score(right) - score(left))[0]?.value;
};

/** Apply explicit values, or select a supported profile when the UI is in automatic mode. */
export const applyChatImageGenerationSettings = (
  args: Record<string, unknown>,
  settings: ChatImageGenerationSettings,
) => {
  const gifRequested = args.outputFormat === 'gif';
  if (!gifRequested && (isHistoricalLocalImageChoice(settings.imageModel) || isHistoricalLocalImageChoice(args.model))) {
    throw new Error('当前选择保留了旧 API 模型，请重新选择钱包模型后再运行');
  }
  const prompt = normalized(args.prompt);
  const options = settings.imageModelOptions || [];
  const requestedModel = normalized(args.model);
  const configuredModel = normalized(settings.imageModel);
  const maskMode = settings.imageMaskMode === 'on' ? 'on' : 'off';
  const requestedOption = options.find(option => option.value === requestedModel || option.label?.toLowerCase() === requestedModel.toLowerCase());
  const gifModels = gifRequested ? options.filter(option => !isHistoricalLocalImageChoice(option.value)
    && (maskMode === 'off' || option.supportsMask === true)
    && option.outputFormats?.some(format => format.trim().toLowerCase() === 'gif')) : [];
  const explicitModel = requestedModel && !isAuto(requestedModel);
  const requestedGif = explicitModel ? gifModels.find(option => option === requestedOption) : undefined;
  if (explicitModel && gifModels.length && !requestedGif) {
    throw new ImageRequestConflict('指定模型不支持本次 GIF 操作，未提交生成。请核对模型能力和 Mask 设置，按用户要求修正参数。');
  }
  const selectedModel = gifRequested
    ? (requestedGif ?? gifModels.find(option => option.value === configuredModel) ?? gifModels[0])?.value
    : explicitModel
      ? requestedOption?.value || requestedModel
      : isAuto(requestedModel) || isAuto(configuredModel)
        ? chooseModel(prompt, options, maskMode === 'on')
        : configuredModel || undefined;
  if (gifRequested && !selectedModel) throw new ImageOutputFormatUnavailable('当前账号暂无可用的 GIF 图片模型，未提交生成请求。');
  if (isHistoricalLocalImageChoice(selectedModel)) {
    throw new Error('当前选择保留了旧 API 模型，请重新选择钱包模型后再运行');
  }
  const selectedOption = options.find(option => option.value === selectedModel);
  const configuredRatio = normalized(settings.imageAspectRatio);
  const configuredResolution = normalized(settings.imageResolution);
  const modelResolutions = selectedOption?.resolutions?.length ? selectedOption.resolutions : settings.imageResolutionOptions || [];
  const requestedResolution = normalized(args.resolution) && !isAuto(args.resolution)
    ? normalized(args.resolution)
    : isAuto(args.resolution) || isAuto(configuredResolution)
      ? inferResolution(prompt, modelResolutions)
      : configuredResolution || undefined;
  const resolution = gifRequested && selectedOption?.resolutions?.length
    && !selectedOption.resolutions.some(value => value.toLowerCase() === requestedResolution?.toLowerCase())
    ? inferResolution(prompt, selectedOption.resolutions) : requestedResolution;
  const resolutionKey = normalized(resolution).toLowerCase();
  const resolutionRatios = resolutionKey ? selectedOption?.aspectRatiosByResolution?.[resolutionKey] : undefined;
  const modelRatios = resolutionRatios?.length
    ? resolutionRatios
    : selectedOption?.aspectRatios?.length
      ? selectedOption.aspectRatios
      : settings.imageAspectRatioOptions || [];
  const requestedRatio = normalized(args.aspectRatio) && !isAuto(args.aspectRatio)
    ? normalized(args.aspectRatio)
    : isAuto(args.aspectRatio) || isAuto(configuredRatio)
      ? inferAspectRatio(prompt, modelRatios)
      : configuredRatio || undefined;
  const aspectRatio = gifRequested && modelRatios.length && !modelRatios.includes(requestedRatio || '')
    ? inferAspectRatio(prompt, modelRatios) : requestedRatio;
  const requestedQuality = normalized(args.quality) || (isAuto(settings.imageQuality) ? '' : normalized(settings.imageQuality));
  const quality = gifRequested && !selectedOption?.supportedQualities?.includes(requestedQuality) ? undefined : requestedQuality;
  if (maskMode === 'on' && selectedOption?.supportsMask !== true) {
    throw new Error('当前生图模型/线路未声明支持 Mask，请先由服务端能力目录明确开启。');
  }
  if (maskMode === 'off') {
    delete args.maskImage;
    delete args.maskAttachmentId;
  } else {
    const maskAttachmentId = normalized(settings.imageMaskAttachmentId) || normalized(args.maskAttachmentId);
    if (!maskAttachmentId) throw new Error('Mask 编辑已开启，请在图片附件中明确指定一张 Mask 图。');
    args.maskAttachmentId = maskAttachmentId;
  }
  const result = { ...args } as Record<string, unknown>;
  const patch: Record<string, string | undefined> = { model: selectedModel, aspectRatio, resolution, quality };
  for (const [key, value] of Object.entries(patch)) {
    if (value) result[key] = value;
    else delete result[key];
  }
  return result;
};
